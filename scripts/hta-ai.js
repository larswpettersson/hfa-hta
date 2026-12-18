/*
  HTA adapter for the HFA AI assistant (scripts/ai-assist.js).
  Sends the task hierarchy and the TTA rows to the model, and applies the HTA it proposes: a complete
  { root, ttaRecords } or a patch (see schemaPrompt). Applied changes go through HTAEditor.replaceState, so
  Ctrl/⌘+Z undoes them.

  The TTA columns belong to the analysis (meta.columns; hfa-ds design principles 1.7, architecture section 8):
  the adapter has no column list of its own. The column part of the prompt is built from the columns for every
  question, the context carries every column's values, and a patch is checked against the columns.
*/
(function () {
  "use strict";
  const editor = window.HTAEditor;
  if (!editor || !window.HFAAssist) return;

  /** The analysis' columns that hold values on a TTA row (taskStep is the link to the task, not a field). */
  const fieldColumns = (s = editor.getState()) =>
    (s.meta?.columns || []).filter((c) => c.id !== "taskStep").slice().sort((a, b) => (a.order ?? 0) - (b.order ?? 0));

  const SYSTEM_PROMPT = `You are an expert human factors analyst working on a Hierarchical Task Analysis (HTA, Annett & Duncan; Stanton) with a Tabular Task Analysis (TTA), supplied as JSON.

Method:
1. Hierarchy: the root is the overall goal; children are sub-goals and operations in the order they are normally carried out. Check that each decomposition is complete (the children together achieve the parent), at a consistent level of detail, and stops where further breakdown adds nothing. Name tasks as actions (verb + object).
2. TTA: each row analyses one task. The analysis defines its own columns (listed below with what each means); fill them in as their descriptions say. A task can have several rows. Do not add fields for columns that do not exist.
3. TTA columns: you can also change the columns themselves when the user asks, or when the purpose of the analysis calls for it: rename them, improve their descriptions, change their type or options, reorder, hide or show them, add new ones and remove ones that are not needed. Explain why, and propose the change as a patch (see "columns" below); nothing changes until the user applies it.

Rules:
- Reference tasks by their ids (1, 1.2, 1.2.3) and TTA rows by their record ids (r1, …). Do not invent tasks without labelling them "proposed".
- Prefer Markdown tables that use the analysis' column names.
- Be concise and specific; state uncertainty instead of guessing, and leave a cell empty rather than inventing content.
- Answer in the language of the user's question; keep the analysis text in the language the analysis is written in.`;

  /** An example value for a column that is valid JSON and valid for the column, for the prompt's examples. */
  const exampleValue = (c) => (c.type === "list" ? ["short text"] : c.type === "select" ? (c.options || [""])[0] : "short text");

  /* Column part of the prompt: built from the analysis for every question, after the (editable) system prompt.
     Written for small local models too (e.g. Gemma): every example is complete, valid JSON built from this analysis'
     own columns and ids, so that it can be copied as it is; there are no "…" placeholders in the JSON, and the JSON
     rules are spelled out. hta-ai is tested on that (hfa-ds tests/hta/ai-small-models.spec.mjs). */
  function columnPrompt() {
    const s = editor.getState();
    const cols = fieldColumns(s);
    const lines = cols.map((c) => {
      const kind = c.type === "list" ? "list of strings" : c.type === "select" ? `one of ${JSON.stringify(c.options || [])}` : "text";
      return `- "${c.id}" (${c.label}; ${kind}${c.visible === false ? "; hidden" : ""})${c.description ? `: ${c.description}` : ""}`;
    });
    // Real ids from the analysis, so that the examples point at a row and a task that exist.
    const row = (s.ttaRecords || [])[0];
    const rowId = row?.id || "r1";
    const leaf = (n) => ((n.children || []).length ? leaf(n.children[0]) : n);
    const taskId = row?.taskId || (s.root ? leaf(s.root).id : "1.1");
    const parentId = s.root?.id || "1";
    const fields = Object.fromEntries(cols.map((c) => [c.id, exampleValue(c)]));
    const json = (o) => "```json\n" + JSON.stringify(o, null, 2) + "\n```";
    const firstCol = cols[0];

    return `

TTA columns of this analysis, in order (Task Step, the link to the task, comes first and is not listed). On a TTA row the key is the field name in quotes, never the label:
${lines.join("\n") || "- (no columns besides the task)"}
A TTA row has only "id", "taskId" and these fields.

The context (below) is the current analysis: "root" is the task tree and "ttaRecords" are the TTA rows. Task ids are hierarchical (1, 1.2, 1.2.3) and follow the position in the tree; the editor renumbers them. Every task has at least one TTA row. Empty values are left out of the context.

HOW TO PROPOSE A CHANGE
Write your answer in text, then give exactly ONE \`\`\`json block with the change. The block must be valid JSON:
1. Double quotes around every key and every text value. No comments, no trailing commas, no "..." or "…" placeholders.
2. The keys of a TTA row are the field names above${firstCol ? ` (for example "${firstCol.id}")` : ""}, not the labels.
3. A list field is an array of strings, for example ["first", "second"]. A select field is exactly one of its options, spelled as listed.
4. Give only the fields you change.
5. Use the ids as they are in the context: row ids such as "${rowId}", task ids such as "${taskId}".

Example 1, fill in or change cells of an existing TTA row (the row's "id" from the context):
${json({ patch: true, ttaRecords: [{ id: rowId, ...fields }] })}

Example 2, add a TTA row to a task (no "id"; the task's "taskId"):
${json({ patch: true, ttaRecords: [{ taskId, ...fields }] })}

Example 3, change the hierarchy: rename a task, add a new task (a new id such as "n1" and a "parent"), remove a task:
${json({ patch: true, tasks: [{ id: taskId, title: "New title" }, { id: "n1", parent: parentId, title: "New sub-task" }], remove: [] })}

Example 4, change the TTA columns: rename and describe a column, add a new column as the first one and fill it in on a row:
${json({ patch: true, columns: [...(firstCol ? [{ id: firstCol.id, label: "New name", description: "What to write in this column." }] : []), { id: "newColumn", label: "New column", type: "text", description: "What to write in this column.", position: 0 }], ttaRecords: [{ id: rowId, newColumn: "short text" }] })}

What a patch does:
- "remove" lists task ids (the task, its sub-tasks and their TTA rows go) and TTA row ids. It is applied first.
- A task whose id exists is updated: "title", and "parent"/"position" move it. A new task needs a new id, a "parent" (an existing task id, or a new id given earlier in the list), and may have a 0-based "position" among the parent's children (default: last) and nested "children" ([{"title": "Sub-task"}]).
- A TTA row whose id exists is merged: only the fields you give change. A row without an id is added to its "taskId" (which may be a new task id); it fills the task's empty row first.
- Several changes go in one block: several rows in "ttaRecords", several tasks in "tasks", several columns in "columns".
- "columns" changes the TTA columns and is applied before the rows, so the same patch can fill a new column. Each entry names a column by its field name "id":
  - An existing column: give only what changes: "label", "description", "type" ("text", "list" or "select"), "options" (a list of texts, for "select"), "visible" (true or false) and "position" (0-based place among the columns above; 0 is first).
  - A new column: a new "id" (a short field name in camelCase, such as "newColumn"), a "label", and optionally "type", "options", "description" and "position" (default: last). Every row gets it empty.
  - Remove a column and its values on every row: ${JSON.stringify({ id: cols.at(-1)?.id || "someColumn", remove: true })}.
  - A type change converts the values: a list becomes text separated by commas and back; a value that is not one of a select column's options is cleared.
  - Task Step, the link to the task, cannot be changed or removed.
Only when the user asks for a complete new analysis, give {"root": {"id": "1", "title": "Goal", "children": []}, "ttaRecords": []} with the same fields instead of a patch.`;
  }

  const QUICK_ACTIONS = [
    ["Review hierarchy", "Review the task hierarchy: is each decomposition complete and at a consistent level of detail, are steps missing or in the wrong order, and are tasks named as actions? Propose the changes as a patch."],
    ["Fill empty cells", "Fill in the TTA cells that are still empty, following each column's description. Leave a cell empty where the analysis gives no basis for it. Return a patch that merges into the existing record ids."],
    ["Review TTA rows", "Check every TTA row against the column descriptions: is each cell filled in as its column asks, are values inconsistent between rows, do tasks lack rows? Point out problems and propose corrections as a patch."],
    ["Summarise", "Summarise the analysis for a meeting: the main findings, organised by the analysis' columns, the open questions, and which tasks or cells are still empty."],
    ["Suggest columns", "Suggest TTA columns that fit the purpose of this analysis: which columns to add, rename, describe better, reorder, hide or remove, and why. Return the changes as a patch with \"columns\"."],
    ["Decompose selection", "Decompose the selected task (or, without a selection, the bottom-level tasks that are too coarse) into sub-tasks in the order they are carried out. Return a patch."],
  ];

  /* ── Context: the columns, the hierarchy without levels and meta, and the rows without empty values ── */
  const isEmptyValue = (v) => (Array.isArray(v) ? !v.length : v === undefined || v === null || String(v).trim() === "");
  const compactTask = (t) => ({ id: t.id, title: t.title, children: (t.children || []).map(compactTask) });
  const compactColumn = (c) => {
    const out = { id: c.id, label: c.label, type: c.type || "text" };
    if (c.options) out.options = c.options;
    if (c.description) out.description = c.description;
    if (c.visible === false) out.visible = false;
    return out;
  };
  function getContext() {
    const s = editor.getState();
    const cols = fieldColumns(s);
    return {
      columns: cols.map(compactColumn),
      root: compactTask(s.root),
      ttaRecords: (s.ttaRecords || []).map((r) => {
        const out = { id: r.id, taskId: r.taskId };
        cols.forEach((c) => { if (!isEmptyValue(r[c.id])) out[c.id] = r[c.id]; });
        return out;
      }),
    };
  }

  const findTask = (node, id) => {
    if (!node) return null;
    if (node.id === id) return node;
    for (const c of node.children || []) { const hit = findTask(c, id); if (hit) return hit; }
    return null;
  };
  const findParent = (node, id) => {
    for (const c of node.children || []) {
      if (c.id === id) return node;
      const hit = findParent(c, id); if (hit) return hit;
    }
    return null;
  };
  const subtreeIds = (node, out = []) => { out.push(node.id); (node.children || []).forEach((c) => subtreeIds(c, out)); return out; };
  const countTasks = (node) => 1 + (node.children || []).reduce((n, c) => n + countTasks(c), 0);

  function getScope() {
    const id = editor.getSelectedTaskId();
    if (!id) return null;
    const ctx = getContext();
    const task = findTask(ctx.root, id);
    if (!task) return null;
    const ids = new Set(subtreeIds(task));
    return { label: `task ${id} "${task.title}"`, items: { task, ttaRecords: ctx.ttaRecords.filter((r) => ids.has(r.taskId)) } };
  }

  /* ── Proposals ── */
  function inspect(obj) {
    if (obj.patch === true) {
      const n = (k) => (Array.isArray(obj[k]) ? obj[k].length : 0);
      const parts = [];
      if (n("columns")) parts.push(`${n("columns")} columns`);
      if (n("tasks")) parts.push(`${n("tasks")} tasks`);
      if (n("ttaRecords")) parts.push(`${n("ttaRecords")} TTA rows`);
      if (n("remove")) parts.push(`remove ${obj.remove.join(", ")}`);
      return { title: `HTA patch · ${parts.join(", ") || "no changes"}`, applyLabel: "Apply to editor" };
    }
    if (obj.root && typeof obj.root === "object" && typeof obj.root.title === "string") {
      return { title: `HTA · ${countTasks(obj.root)} tasks, ${(obj.ttaRecords || []).length} TTA rows`, applyLabel: "Load into editor",
        confirm: "Replace the hierarchy and the TTA table with this analysis? (Ctrl/⌘+Z undoes it.)" };
    }
    return null;
  }

  /* Small models often write a column's label instead of its field name ("Related Hazards" for "hazards"), or a select
     value in other letter case ("low" for "Low"). Both are read as what they clearly mean; anything else that is not
     a column or an option is still refused. */
  const fold = (x) => String(x ?? "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
  function columnFor(key, cols) {
    return cols.find((c) => c.id === key) || cols.find((c) => fold(c.id) === fold(key) || fold(c.label) === fold(key)) || null;
  }

  /** A row's values from a proposal, checked against the columns: unknown fields and select values outside the
      options are refused; list values become arrays and text values strings. */
  function recordFields(r, cols, where) {
    const known = new Map();
    const unknown = [];
    Object.keys(r).forEach((k) => {
      if (["id", "taskId"].includes(k)) return;
      const c = columnFor(k, cols);
      if (c) known.set(k, c); else unknown.push(k);
    });
    if (unknown.length) {
      throw new Error(`${where} has field${unknown.length === 1 ? "" : "s"} ${unknown.map((k) => `"${k}"`).join(", ")} that ${unknown.length === 1 ? "is not a column" : "are not columns"} of this analysis. The fields are ${cols.map((c) => `"${c.id}"`).join(", ")}.`);
    }
    const out = {};
    known.forEach((c, k) => {
      const v = r[k];
      if (c.type === "list") {
        out[c.id] = Array.isArray(v) ? v.map(String).map((x) => x.trim()).filter(Boolean) : String(v ?? "").split(",").map((x) => x.trim()).filter(Boolean);
      } else {
        let text = (Array.isArray(v) ? v.join(", ") : String(v ?? "")).trim();
        if (c.type === "select" && text) {
          const option = (c.options || []).find((o) => o === text) || (c.options || []).find((o) => fold(o) === fold(text));
          if (!option) throw new Error(`${where}: "${text}" is not one of the options of "${c.label}" (${(c.options || []).join(", ")}).`);
          text = option;
        }
        out[c.id] = text;
      }
    });
    return out;
  }
  const emptyFields = (cols) => Object.fromEntries(cols.map((c) => [c.id, c.type === "list" ? [] : ""]));

  /** A free field name from a label: camelCase letters and digits, not reserved and not taken. */
  function columnIdFrom(text, taken) {
    const words = String(text || "").normalize("NFKD").replace(/[\u0300-\u036f]/g, "").match(/[A-Za-z0-9]+/g) || ["column"];
    let base = words.map((w, i) => (i ? w[0].toUpperCase() + w.slice(1).toLowerCase() : w.toLowerCase())).join("");
    if (/^\d/.test(base)) base = "c" + base;
    let id = base;
    for (let n = 2; taken.has(id) || ["id", "taskId", "taskStep"].includes(id); n++) id = `${base}${n}`;
    return id;
  }

  /** The value of a cell after its column changes type (and options). */
  function convertValue(v, col) {
    if (col.type === "list") return Array.isArray(v) ? v : String(v ?? "").split(",").map((x) => x.trim()).filter(Boolean);
    const text = (Array.isArray(v) ? v.join(", ") : String(v ?? "")).trim();
    if (col.type !== "select" || !text) return text;
    return (col.options || []).find((o) => o === text) || (col.options || []).find((o) => fold(o) === fold(text)) || "";
  }

  /* The "columns" of a patch (design principles 1.7): change, add, move, hide or remove TTA columns. Task Step, the
     link to the task, stays first and cannot be changed. Returns the number of columns changed, added or removed. */
  function applyColumns(s, list) {
    const all = (s.meta.columns || []).slice().sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
    const taskStep = all.find((c) => c.id === "taskStep");
    const fieldsInOrder = all.filter((c) => c.id !== "taskStep");
    const rows = s.ttaRecords || [];
    let n = 0;
    list.forEach((c, i) => {
      if (!c || typeof c !== "object") return;
      const where = `Column ${c.id ?? c.label ?? i + 1}`;
      if (c.id === "taskStep" || (taskStep && c.id == null && fold(c.label) === fold(taskStep.label))) {
        throw new Error("Task Step, the link to the task, cannot be changed or removed.");
      }
      let col = c.id != null ? columnFor(String(c.id), fieldsInOrder) : null;
      if (c.remove === true) {
        if (!col) throw new Error(`${where} cannot be removed: there is no such column.`);
        fieldsInOrder.splice(fieldsInOrder.indexOf(col), 1);
        rows.forEach((r) => { delete r[col.id]; });
        n++;
        return;
      }
      if (!col) {
        const label = String(c.label || "").trim();
        if (!label) throw new Error(`New ${where.toLowerCase()} needs a "label".`);
        const taken = new Set(all.map((x) => x.id).concat(fieldsInOrder.map((x) => x.id)));
        const wanted = c.id != null && /^[A-Za-z][A-Za-z0-9_]*$/.test(String(c.id)) && !taken.has(String(c.id)) && !["id", "taskId"].includes(String(c.id));
        col = { id: wanted ? String(c.id) : columnIdFrom(label, taken), label, description: "", visible: true, type: "text" };
        fieldsInOrder.push(col);
        rows.forEach((r) => { r[col.id] = ""; });
      }
      if (typeof c.label === "string" && c.label.trim()) col.label = c.label.trim();
      if (typeof c.description === "string") col.description = c.description.trim();
      if (typeof c.visible === "boolean") col.visible = c.visible;
      const options = Array.isArray(c.options) ? c.options.map((o) => String(o).trim()).filter(Boolean) : null;
      const type = c.type != null ? String(c.type).toLowerCase() : options ? "select" : col.type || "text";
      if (!["text", "list", "select"].includes(type)) throw new Error(`${where}: type "${c.type}" is not "text", "list" or "select".`);
      if (type === "select" && !(options || col.options || []).length) throw new Error(`${where}: a "select" column needs "options".`);
      if (type !== (col.type || "text") || options) {
        col.type = type;
        if (type === "select") col.options = options || col.options; else delete col.options;
        rows.forEach((r) => { if (r[col.id] !== undefined) r[col.id] = convertValue(r[col.id], col); });
      }
      if (Number.isInteger(c.position)) {
        fieldsInOrder.splice(fieldsInOrder.indexOf(col), 1);
        fieldsInOrder.splice(Math.max(0, Math.min(fieldsInOrder.length, c.position)), 0, col);
      }
      n++;
    });
    s.meta.columns = (taskStep ? [taskStep] : []).concat(fieldsInOrder).map((c, i) => ({ ...c, order: i }));
    return n;
  }

  /** Merge an HTA patch into the current state. Returns { state, stats }. */
  function applyPatch(cur, patch) {
    const s = JSON.parse(JSON.stringify(cur));
    const stats = { added: 0, changed: 0, removed: 0, columns: 0 };
    if (Array.isArray(patch.columns) && patch.columns.length) stats.columns = applyColumns(s, patch.columns);
    // A column's field name in "remove" (an easy mistake) removes that column.
    const colRemovals = (Array.isArray(patch.remove) ? patch.remove : []).map(String)
      .filter((id) => !s.ttaRecords.some((r) => r.id === id) && !findTask(s.root, id) && columnFor(id, fieldColumns(s)));
    if (colRemovals.length) stats.columns += applyColumns(s, colRemovals.map((id) => ({ id, remove: true })));
    const cols = fieldColumns(s);
    const isEmptyRecord = (r) => cols.every((c) => isEmptyValue(r[c.id]));
    const recIds = () => new Set(s.ttaRecords.map((r) => r.id));
    let seq = 1;
    const newRecId = () => { const used = recIds(); let id; do id = `r-ai${seq++}`; while (used.has(id)); return id; };

    (Array.isArray(patch.remove) ? patch.remove : []).forEach((id) => {
      id = String(id);
      const rec = s.ttaRecords.findIndex((r) => r.id === id);
      if (rec >= 0) { s.ttaRecords.splice(rec, 1); stats.removed++; return; }
      if (id === s.root.id) throw new Error("The root task cannot be removed.");
      const parent = findParent(s.root, id);
      if (!parent) return;
      const node = parent.children.find((c) => c.id === id);
      const gone = new Set(subtreeIds(node));
      parent.children = parent.children.filter((c) => c !== node);
      s.ttaRecords = s.ttaRecords.filter((r) => !gone.has(r.taskId));
      stats.removed++;
    });

    // New tasks keep their temporary ids until the editor renumbers the tree, so TTA rows can point at them.
    const build = (t, fallbackId) => ({ id: String(t.id || fallbackId), title: String(t.title || "").trim(), level: 0,
      children: (t.children || []).map((c, i) => build(c, `${t.id || fallbackId}-${i + 1}`)) });
    const place = (parent, node, position) => {
      parent.children = parent.children || [];
      const at = Number.isInteger(position) ? Math.max(0, Math.min(parent.children.length, position)) : parent.children.length;
      parent.children.splice(at, 0, node);
    };
    (Array.isArray(patch.tasks) ? patch.tasks : []).forEach((t, i) => {
      if (!t || typeof t !== "object") return;
      const existing = t.id != null ? findTask(s.root, String(t.id)) : null;
      if (existing) {
        if (typeof t.title === "string" && t.title.trim()) existing.title = t.title.trim();
        if (t.parent != null && existing !== s.root) {
          const target = findTask(existing, String(t.parent)) ? null : findTask(s.root, String(t.parent));
          if (!target) throw new Error(`Cannot move task ${t.id} under ${t.parent}.`);
          const from = findParent(s.root, existing.id);
          from.children = from.children.filter((c) => c !== existing);
          place(target, existing, t.position);
        } else if (Number.isInteger(t.position) && existing !== s.root) {
          const from = findParent(s.root, existing.id);
          from.children = from.children.filter((c) => c !== existing);
          place(from, existing, t.position);
        }
        stats.changed++;
        return;
      }
      if (t.parent == null) throw new Error(`New task ${t.id || "(no id)"} needs a "parent".`);
      const parent = findTask(s.root, String(t.parent));
      if (!parent) throw new Error(`Parent ${t.parent} of new task ${t.id || "(no id)"} not found.`);
      const node = build(t, `n-ai${i + 1}`);
      if (!node.title) throw new Error(`New task ${node.id} needs a title.`);
      place(parent, node, t.position);
      stats.added++;
    });

    (Array.isArray(patch.ttaRecords) ? patch.ttaRecords : []).forEach((r) => {
      if (!r || typeof r !== "object") return;
      const where = `TTA row ${r.id || `for task ${r.taskId ?? "?"}`}`;
      const fields = recordFields(r, cols, where);
      let hit = r.id != null ? s.ttaRecords.find((x) => x.id === String(r.id)) : null;
      // An id that does not exist, given with a task that has exactly one row, means that row (a mistyped or
      // invented row id is a common mistake of small models).
      if (!hit && r.id != null && r.taskId != null) {
        const onTask = s.ttaRecords.filter((x) => x.taskId === String(r.taskId));
        if (onTask.length === 1) hit = onTask[0];
      }
      if (!hit && r.id != null && r.taskId == null) {
        throw new Error(`${where} does not exist. Use a row id from the context, or give "taskId" to add a row to a task.`);
      }
      if (hit) {
        Object.assign(hit, fields);
        if (r.taskId != null && findTask(s.root, String(r.taskId))) hit.taskId = String(r.taskId);
        stats.changed++;
        return;
      }
      const taskId = String(r.taskId ?? "");
      if (!findTask(s.root, taskId)) throw new Error(`${where} points at unknown task ${taskId || "(none)"}.`);
      const blank = s.ttaRecords.find((x) => x.taskId === taskId && isEmptyRecord(x));
      if (blank) { Object.assign(blank, fields); stats.changed++; return; }
      const id = r.id != null && !recIds().has(String(r.id)) ? String(r.id) : newRecId();
      s.ttaRecords.push({ id, taskId, ...emptyFields(cols), ...fields });
      stats.added++;
    });
    return { state: s, stats };
  }

  function apply(obj) {
    if (obj.patch === true) {
      const { state, stats } = applyPatch(editor.getState(), obj);
      editor.replaceState(state);
      return `Patch applied: ${stats.added} added, ${stats.changed} changed, ${stats.removed} removed${stats.columns ? `, ${stats.columns} column${stats.columns === 1 ? "" : "s"} changed` : ""}. Ctrl/⌘+Z undoes it.`;
    }
    const cols = fieldColumns();
    const rows = (obj.ttaRecords || []).map((r, i) => ({ ...r, ...recordFields(r, cols, `TTA row ${r.id || i + 1}`) }));
    editor.replaceState({ root: obj.root, ttaRecords: rows });
    return "Analysis loaded. Ctrl/⌘+Z undoes it.";
  }

  window.HTAAssist = HFAAssist.mount({
    id: "hta",
    title: "HTA analysis",
    content: document.querySelector(".main-content"),
    systemPrompt: SYSTEM_PROMPT,
    schemaPrompt: columnPrompt,
    contextLabel: "Current HTA and TTA (JSON)",
    getContext,
    getScope,
    quickActions: QUICK_ACTIONS,
    inspect,
    apply,
    snapshot: () => editor.getState(),
    restore: (snap) => editor.replaceState(snap),
    welcome: "Pick a provider in **Settings…**, then use a quick action or ask a question. The task hierarchy, the TTA columns with their descriptions, and the TTA rows are sent with every request; select a task to focus on it and its sub-tasks. The AI can also change the TTA columns: rename them, describe them, change their type, reorder, hide, add or remove them (try **Suggest columns**). Nothing changes until you press **Apply to editor**, and Ctrl/⌘+Z undoes it.",
    exportName: "hta-analysis",
  });
  window.HTAAssist.applyPatch = applyPatch;
})();
