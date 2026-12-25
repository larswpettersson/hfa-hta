(function () {
  "use strict";

  const DIAGRAM_VERSION = 2;
  const UPDATE_DEBOUNCE_MS = 3000;
  const HISTORY_LIMIT = 100;
  const COLUMN_STORAGE_KEY = "hta-tta-columns";
  const SPLIT_STORAGE_KEY = "hta-tta-split-pct";
  const SPLIT_DEFAULT_PCT = 42;
  const SPLIT_MIN_PCT = 20;
  const SPLIT_MAX_PCT = 75;

  const EXTERNAL_ERROR_MODES = [
    "Omission",
    "Action too much",
    "Action too little",
    "Action too late",
    "Action too early",
    "Mis-ordering",
    "Wrong action",
  ];

  /* The HEI columns: used for a new analysis and for files without meta.columns, and restored by Reset. They are
     ordinary columns: an analysis can rename or delete any of them. Only taskStep (the link to the HTA task) is
     always there. Each column has a short description: it shows as the header's tooltip and tells the AI support
     what the column means. A renamed HEI column does not keep the default description (see normalizeColumns). */
  const DEFAULT_COLUMNS = [
    { id: "taskStep", label: "Task Step", visible: true, order: 0,
      description: "The HTA task this row analyses (id and title)." },
    { id: "externalErrorMode", label: "External Error Mode", visible: true, order: 1,
      type: "select", options: EXTERNAL_ERROR_MODES,
      description: "How the task can go wrong, e.g. omission, action too early or too late, wrong action." },
    { id: "recovery", label: "Recovery", visible: true, order: 2, type: "text",
      description: "How the error can be noticed and corrected before it has an effect, and at which step." },
    { id: "consequence", label: "Consequence", visible: true, order: 3, type: "text",
      description: "What happens if the error is not recovered." },
    { id: "humanErrorType", label: "Human Error Type", visible: true, order: 4, type: "text",
      description: "The kind of error: slip, lapse, rule- or knowledge-based mistake, or violation." },
    { id: "psf", label: "PSFs", visible: true, order: 5, type: "list",
      description: "Performance shaping factors that make the error more likely, e.g. time pressure, interface, training. Separate with commas." },
    { id: "comments", label: "Comments", visible: true, order: 6, type: "text",
      description: "Notes, open questions and proposed measures." },
  ];
  const defaultColumns = () => JSON.parse(JSON.stringify(DEFAULT_COLUMNS));

  const hierarchyEl = document.getElementById("hierarchy");
  const connectorsSvg = document.getElementById("connectors");
  const textInput = document.getElementById("textInput"); // absent in HTA.html
  const statusMessage = document.getElementById("statusMessage");
  const importFileInput = document.getElementById("import-state-file");
  const ttaThead = document.getElementById("ttaThead");
  const ttaTbody = document.getElementById("ttaTbody");
  const columnPicker = document.getElementById("columnPicker");
  const columnPickerList = document.getElementById("columnPickerList");
  const htaPanel = document.getElementById("htaPanel");
  const htaViewport = document.getElementById("htaViewport");
  const splitResizer = document.getElementById("splitResizer");
  const mainContent = document.getElementById("mainContent");

  let state = null;
  const ui = { selectedTaskId: null, keyboardHoverId: null };
  let spacePanArmed = false;
  let isPanning = false;
  let panLast = { x: 0, y: 0 };
  let ignoreClickAfterPan = false;
  let isSplitResizing = false;
  const taskElements = new Map();

  let history = [];
  let historyIndex = 0;
  let stateHistory = [];
  let stateHistoryIndex = -1;
  let isUndoRedo = false;
  let selectionAnchor = null;
  let currentLinePosition = null;
  let updateTimeout = null;
  let resizeTimeout = null;
  let syncingTextPanel = false;
  let editSession = null;
  let blurNavigation = null; // 'tab' | 'apply' | 'cancel' | null
  let recordIdSeq = 1;

  // ---------- Status ----------

  function showStatus(message, type = "info") {
    if (!statusMessage) return;
    statusMessage.textContent = message;
    statusMessage.className = `status-message show ${type}`;
    setTimeout(() => {
      statusMessage.className = "status-message";
    }, type === "error" ? 5000 : 2000);
  }

  function readEditableText(el) {
    return (el.innerText ?? el.textContent ?? "").replace(/\r\n?/g, "\n");
  }

  function writeEditableText(el, text) {
    el.textContent = text;
  }

  function isModClick(evt) {
    return !!(evt.metaKey || evt.ctrlKey);
  }

  // ---------- Pure tree helpers ----------

  function wrapText(text, maxChars = 40) {
    if (!text || text.length <= maxChars) return text;
    const words = text.split(" ");
    const lines = [];
    let currentLine = "";
    words.forEach((word) => {
      if ((currentLine + word).length <= maxChars) {
        currentLine += (currentLine ? " " : "") + word;
      } else {
        if (currentLine) lines.push(currentLine);
        currentLine = word;
      }
    });
    if (currentLine) lines.push(currentLine);
    return lines.join("\n");
  }

  function cloneNode(node) {
    return {
      id: node.id,
      title: node.title,
      level: node.level ?? 0,
      children: (node.children || []).map(cloneNode),
    };
  }

  function findTask(node, id) {
    if (!node) return null;
    if (node.id === id) return node;
    for (const child of node.children || []) {
      const found = findTask(child, id);
      if (found) return found;
    }
    return null;
  }

  /** Returns parent node of `id`, or null if `id` is root / not found. */
  function findParentOf(root, id) {
    if (!root || root.id === id) return null;
    for (const child of root.children || []) {
      if (child.id === id) return root;
      const found = findParentOf(child, id);
      if (found) return found;
    }
    return null;
  }

  /** { parent, siblings, index, node } for a non-root task; null if root/missing. */
  function getSiblingContext(root, taskId) {
    const parent = findParentOf(root, taskId);
    if (!parent) return null;
    const siblings = parent.children || [];
    const index = siblings.findIndex((c) => c.id === taskId);
    if (index < 0) return null;
    return { parent, siblings, index, node: siblings[index] };
  }

  function countTasks(node) {
    if (!node) return 0;
    return 1 + (node.children || []).reduce((n, c) => n + countTasks(c), 0);
  }

  function collectLineMap(root) {
    /** Build ordered list of { id, title, lineIndex } from tree walk (pre-order). */
    const map = [];
    function walk(node) {
      if (!node) return;
      map.push({ id: node.id, title: node.title });
      (node.children || []).forEach(walk);
    }
    walk(root);
    return map;
  }

  function parseHierarchy(text) {
    const lines = String(text || "")
      .split("\n")
      .filter((line) => line.trim());
    if (!lines.length) return null;

    const items = lines.map((line) => ({
      indent: line.search(/\S/),
      title: line.trim(),
    }));

    const root = {
      id: "1",
      title: items[0].title,
      level: 0,
      children: [],
    };
    const stack = [{ node: root, indent: items[0].indent }];

    for (let i = 1; i < items.length; i++) {
      const item = items[i];
      while (stack.length > 1 && stack[stack.length - 1].indent >= item.indent) {
        stack.pop();
      }
      const parent = stack[stack.length - 1].node;
      const newId = `${parent.id}.${parent.children.length + 1}`;
      const newNode = {
        id: newId,
        title: item.title,
        level: parent.level + 1,
        children: [],
      };
      parent.children.push(newNode);
      stack.push({ node: newNode, indent: item.indent });
    }
    return root;
  }

  function treeToIndentedText(node, indent = 0) {
    if (!node) return "";
    const lines = [`${"\t".repeat(indent)}${node.title}`];
    for (const child of node.children || []) {
      lines.push(treeToIndentedText(child, indent + 1));
    }
    return lines.join("\n");
  }

  function reassignIds(node, id = "1", level = 0) {
    node.id = id;
    node.level = level;
    (node.children || []).forEach((child, i) => {
      reassignIds(child, `${id}.${i + 1}`, level + 1);
    });
    return node;
  }

  /** Reassign hierarchical ids and remap ttaRecords.taskId to match. */
  function reassignIdsAndRemapTta(s) {
    if (!s?.root) return;
    function stamp(node) {
      node._prevId = node.id;
      (node.children || []).forEach(stamp);
    }
    stamp(s.root);
    reassignIds(s.root);
    const idMap = new Map();
    function unstamp(node) {
      idMap.set(node._prevId, node.id);
      delete node._prevId;
      (node.children || []).forEach(unstamp);
    }
    unstamp(s.root);
    (s.ttaRecords || []).forEach((r) => {
      if (idMap.has(r.taskId)) r.taskId = idMap.get(r.taskId);
    });
  }

  // ---------- Validation ----------

  function validateState(s) {
    const warnings = [];
    if (!s || !s.root) warnings.push("Missing root task.");
    else if (!s.root.title || !String(s.root.title).trim()) {
      warnings.push("Root title is empty.");
    }
    return warnings;
  }

  function validateImportState(s) {
    const errors = [];
    const warnings = [];

    if (!s || typeof s !== "object") {
      errors.push({
        path: "$",
        message: "The file must contain a JSON object.",
        fix: 'Provide { "version": 1, "meta": { "theme": "light" }, "root": { "id": "1", "title": "...", "children": [] } }.',
      });
      return { errors, warnings };
    }

    if (s.version != null && Number(s.version) !== DIAGRAM_VERSION) {
      warnings.push({
        path: "version",
        message: `version=${s.version}; expected ${DIAGRAM_VERSION}.`,
        fix: `Set "version": ${DIAGRAM_VERSION}.`,
      });
    }

    if (!s.root || typeof s.root !== "object") {
      errors.push({
        path: "root",
        message: "Missing root task object.",
        fix: 'Add "root": { "id": "1", "title": "Root Task", "children": [] }.',
      });
      return { errors, warnings };
    }

    function walk(node, path) {
      if (!node || typeof node !== "object") {
        errors.push({
          path,
          message: "Task node must be an object.",
          fix: `Replace ${path} with { "title": "...", "children": [] }.`,
        });
        return;
      }
      if (typeof node.title !== "string" || !node.title.trim()) {
        errors.push({
          path: `${path}.title`,
          message: "Task title must be a non-empty string.",
          fix: `Set ${path}.title to a non-empty string.`,
        });
      }
      if (node.children != null && !Array.isArray(node.children)) {
        errors.push({
          path: `${path}.children`,
          message: `children must be an array (got ${typeof node.children}).`,
          fix: `Set ${path}.children to [] or an array of task objects.`,
        });
        return;
      }
      (node.children || []).forEach((child, i) => walk(child, `${path}.children[${i}]`));
    }

    walk(s.root, "root");
    return { errors, warnings };
  }

  function formatImportValidationMessage(errors, warnings) {
    const parts = [];
    if (errors.length) {
      parts.push(`Cannot open the file (${errors.length} error${errors.length === 1 ? "" : "s"}):\n`);
      errors.forEach((e, i) => {
        parts.push(`${i + 1}. [${e.path}] ${e.message}`);
        if (e.fix) parts.push(`   Fix: ${e.fix}`);
      });
    }
    if (warnings.length) {
      if (parts.length) parts.push("");
      parts.push(`Warnings (${warnings.length}):\n`);
      warnings.forEach((w, i) => {
        parts.push(`${i + 1}. [${w.path}] ${w.message}`);
        if (w.fix) parts.push(`   Fix: ${w.fix}`);
      });
    }
    return parts.join("\n");
  }

  function normalizeImportedState(raw) {
    const theme =
      raw?.meta?.theme === "dark" || raw?.theme === "dark" ? "dark" : "light";
    let root = raw?.root ? cloneNode(raw.root) : null;
    if (!root && typeof raw?.text === "string") {
      root = parseHierarchy(raw.text);
    }
    if (root) reassignIds(root);
    const columns = normalizeColumns(raw?.meta?.columns);
    const ttaRecords = normalizeTtaRecords(raw?.ttaRecords, columns);
    return {
      version: DIAGRAM_VERSION,
      meta: { theme, columns },
      root,
      ttaRecords,
    };
  }

  /** Ids a column cannot use: the row's own fields. */
  const RESERVED_RECORD_KEYS = new Set(["id", "taskId", "taskStep"]);

  /**
   * Columns come from meta.columns, exactly as the analysis defines them; a file without columns gets the HEI
   * columns. Only taskStep is added when missing. Per column: id, label, description, type ("text" | "list" |
   * "select"), options (for select), visible, order. A column with an HEI id and no type of its own takes the HEI
   * type (older files), and an HEI column keeps its default description only while its label is the default.
   */
  function normalizeColumns(cols) {
    if (!Array.isArray(cols) || !cols.length) {
      try {
        const cached = JSON.parse(localStorage.getItem(COLUMN_STORAGE_KEY) || "null");
        if (Array.isArray(cached) && cached.length) {
          return normalizeColumns(cached);
        }
      } catch (_) {
        /* ignore */
      }
      return defaultColumns();
    }
    const defById = new Map(DEFAULT_COLUMNS.map((c) => [c.id, c]));
    const seen = new Set();
    const out = [];
    cols.forEach((c, i) => {
      if (!c || typeof c.id !== "string" || !c.id.trim() || seen.has(c.id)) return;
      if (c.id !== "taskStep" && RESERVED_RECORD_KEYS.has(c.id)) return;
      seen.add(c.id);
      const def = defById.get(c.id);
      const label = String(c.label || def?.label || c.id);
      const options = Array.isArray(c.options) && c.options.length ? c.options.map(String) : null;
      let type = ["text", "list", "select"].includes(c.type) ? c.type : options ? "select" : def?.type || "text";
      const col = {
        id: c.id,
        label,
        description:
          typeof c.description === "string"
            ? c.description.trim()
            : def && label === def.label ? def.description : "",
        visible: c.visible !== false,
        order: typeof c.order === "number" ? c.order : def ? def.order : i,
      };
      if (c.id !== "taskStep") {
        const opts = options || (type === "select" && def?.options ? [...def.options] : null);
        if (type === "select" && !opts) type = "text";
        col.type = type;
        if (type === "select") col.options = opts;
      }
      out.push(col);
    });
    if (!seen.has("taskStep")) {
      out.push({ ...defaultColumns()[0], order: Math.min(0, ...out.map((c) => c.order)) - 1 });
    }
    return out.sort((a, b) => a.order - b.order);
  }

  /** A value in the shape its column expects: a list column holds an array of strings, others a string. */
  function columnValue(col, value) {
    if (col.type === "list") {
      return Array.isArray(value)
        ? value.map(String).filter(Boolean)
        : String(value ?? "").split(",").map((v) => v.trim()).filter(Boolean);
    }
    return Array.isArray(value) ? value.join(", ") : String(value ?? "");
  }

  /** Rows keep every field they have (nothing is dropped on import); the columns' fields get their shape. */
  function normalizeTtaRecords(list, columns) {
    if (!Array.isArray(list)) return [];
    const cols = (columns || []).filter((c) => c.id !== "taskStep");
    return list
      .filter((r) => r && typeof r === "object")
      .map((r, i) => {
        const out = JSON.parse(JSON.stringify(r));
        out.id = typeof r.id === "string" && r.id ? r.id : `r${i + 1}`;
        out.taskId = String(r.taskId || "");
        cols.forEach((c) => {
          out[c.id] = columnValue(c, r[c.id]);
        });
        return out;
      });
  }

  function newRecordId() {
    const id = `r${Date.now().toString(36)}${recordIdSeq++}`;
    return id;
  }

  function sampleSeedState() {
    const root = parseHierarchy(
      "Operate Train\n\tSet Speed\n\tApply Brake"
    );
    reassignIds(root);
    return {
      version: DIAGRAM_VERSION,
      meta: { theme: "light", columns: defaultColumns() },
      root,
      ttaRecords: [
        {
          id: "r1",
          taskId: "1.1",
          externalErrorMode: "Action too much",
          recovery: "Auto-cutout",
          consequence: "Overspeed",
          humanErrorType: "Skill-based slip",
          psf: ["Interface"],
          comments: "",
        },
        {
          id: "r2",
          taskId: "1.1",
          externalErrorMode: "Action too late",
          recovery: "Driver prompt",
          consequence: "Late arrival",
          humanErrorType: "Rule-based mistake",
          psf: ["Procedures"],
          comments: "",
        },
        {
          id: "r3",
          taskId: "1.2",
          externalErrorMode: "Omission",
          recovery: "Signal alert",
          consequence: "Signal passed",
          humanErrorType: "Lapse",
          psf: ["Environment"],
          comments: "",
        },
      ],
    };
  }

  // ---------- Serialize / hydrate ----------

  function serializeState(s = state) {
    return {
      version: DIAGRAM_VERSION,
      meta: {
        theme: s.meta?.theme || "light",
        columns: (s.meta?.columns || DEFAULT_COLUMNS).map((c) => ({ ...c })),
      },
      root: cloneNode(s.root),
      ttaRecords: JSON.parse(JSON.stringify(s.ttaRecords || [])),
    };
  }

  function hydrateFromDom() {
    if (textInput?.value?.trim()) {
      const root = parseHierarchy(textInput.value);
      const theme = document.body.dataset.theme === "dark" ? "dark" : "light";
      return {
        version: DIAGRAM_VERSION,
        meta: { theme, columns: defaultColumns() },
        root,
        ttaRecords: [],
      };
    }
    const seed = sampleSeedState();
    const theme = document.body.dataset.theme === "dark" ? "dark" : "light";
    seed.meta.theme = theme;
    return seed;
  }

  // ---------- Theme ----------

  function setTheme(theme) {
    const next = theme === "dark" ? "dark" : "light";
    document.body.dataset.theme = next;
    document.querySelectorAll(".theme-toggle").forEach((b) => b.setAttribute("aria-checked", String(next === "dark")));
    if (state) state.meta.theme = next;
  }

  // ---------- Edit session (Bowtie parity) ----------

  function startEditSession(el, getValue, setValue) {
    editSession = { el, originalValue: getValue(), getValue, setValue };
  }

  function applyEditSession() {
    if (!editSession) return;
    const { el, setValue } = editSession;
    const value = readEditableText(el);
    el.dataset.full = value;
    setValue(value);
    editSession = null;
    commit(() => {});
  }

  function cancelEditSession() {
    if (!editSession) return;
    const { el, originalValue, setValue } = editSession;
    setValue(originalValue);
    el.dataset.full = originalValue;
    writeEditableText(el, originalValue);
    editSession = null;
    commit(() => {});
  }

  function isEditContextSelected(el) {
    const taskEl = el.closest(".task");
    if (!taskEl) return false;
    return ui.selectedTaskId === taskEl.dataset.taskId;
  }

  // The reason for a blur (Enter, Esc, Tab) belongs to that one blur: it is cleared whether or not a session was open,
  // so that it cannot decide how the next, unrelated blur is treated.
  function handleEditBlur(el) {
    const reason = blurNavigation;
    blurNavigation = null;
    if (!editSession || editSession.el !== el) return;
    if (reason === "cancel" || reason === "apply") return;
    applyEditSession(); // a click elsewhere and Tab both confirm the edit; nothing is lost silently
  }

  function beginFieldEdit(taskEl, role = "description") {
    if (!taskEl) return;
    const field = taskEl.querySelector(`[data-role="${role}"]`);
    if (!field) return;
    clearKeyboardHover();
    taskEl.classList.remove("selected");
    ui.selectedTaskId = null;
    field.focus();
  }

  function finishEditingAfterApply(taskId) {
    if (!taskId) return;
    selectTask(taskId, { skipTextFocus: true });
  }

  function clearKeyboardHover() {
    ui.keyboardHoverId = null;
    document.querySelectorAll(".task.is-keyboard-hover").forEach((el) => {
      el.classList.remove("is-keyboard-hover");
    });
  }

  function applyKeyboardHoverUI() {
    document.querySelectorAll(".task.is-keyboard-hover").forEach((el) => {
      el.classList.remove("is-keyboard-hover");
    });
    if (!ui.keyboardHoverId) return;
    const el = taskElements.get(ui.keyboardHoverId);
    if (el) el.classList.add("is-keyboard-hover");
  }

  function setKeyboardNavTarget(taskEl, { select = false } = {}) {
    if (!taskEl) return;
    const id = taskEl.dataset.taskId;
    ui.keyboardHoverId = id;
    if (select) {
      ui.selectedTaskId = id;
    } else {
      ui.selectedTaskId = null;
    }
    applySelectionUI();
    applyKeyboardHoverUI();
    taskEl.scrollIntoView({ block: "nearest", inline: "nearest" });
  }

  function getTaskElsInOrder() {
    return collectLineMap(state?.root)
      .map((entry) => taskElements.get(entry.id))
      .filter(Boolean);
  }

  /* Indication (design principle 5.3): the task the mouse or the arrow keys point at gets the hovered shadow. It is not the
     selection: it never changes what is selected. The mouse and the keys take over from each other; only a real mouse
     movement counts, and the last indicated task is where the next arrow starts. */
  function setIndicated(id) {
    ui.keyboardHoverId = id;
    if (id) ui.indicationOrigin = id;
    applyKeyboardHoverUI();
  }

  /** Arrows move the indication to the nearest task in the arrow's direction on the screen (5.2); same row or column first. */
  function navigateTasks(key) {
    const dir = { ArrowRight: [1, 0], ArrowLeft: [-1, 0], ArrowDown: [0, 1], ArrowUp: [0, -1] }[key];
    if (!dir) return;
    const items = [];
    taskElements.forEach((el, id) => {
      const box = el.querySelector(".task-box") || el;
      const r = box.getBoundingClientRect();
      if (r.width || r.height) items.push({ id, el, r });
    });
    if (!items.length) return;
    const startId = ui.keyboardHoverId || ui.indicationOrigin || ui.selectedTaskId;
    const cur = items.find((it) => it.id === startId);
    const go = (it) => { setIndicated(it.id); it.el.scrollIntoView({ block: "nearest", inline: "nearest" }); };
    if (!cur) { go(items.slice().sort((a, b) => a.r.top - b.r.top || a.r.left - b.r.left)[0]); return; }
    // the first arrow after the mouse left the tasks shows the indication on the remembered task before it moves on
    if (!ui.keyboardHoverId) { go(cur); return; }
    const [dx, dy] = dir;
    const cx = cur.r.left + cur.r.width / 2, cy = cur.r.top + cur.r.height / 2;
    let best = null;
    for (const it of items) {
      if (it === cur) continue;
      const mx = it.r.left + it.r.width / 2 - cx, my = it.r.top + it.r.height / 2 - cy;
      const along = dx ? mx * dx : my * dy, across = dx ? Math.abs(my) : Math.abs(mx);
      if (along <= 1) continue;
      const overlap = dx ? Math.min(it.r.bottom, cur.r.bottom) - Math.max(it.r.top, cur.r.top) > 0
        : Math.min(it.r.right, cur.r.right) - Math.max(it.r.left, cur.r.left) > 0;
      const score = [overlap ? 0 : 1, along + 2 * across];
      if (!best || score[0] < best.score[0] || (score[0] === best.score[0] && score[1] < best.score[1])) best = { it, score };
    }
    if (best) go(best.it);
  }

  /** Hover: ←→ move keyboard hover among siblings (same level). */
  function navigateSiblingHover(direction) {
    const hoverId = ui.keyboardHoverId;
    if (!hoverId || !state?.root) return false;
    const ctx = getSiblingContext(state.root, hoverId);
    if (!ctx) return false;
    const next = ctx.index + direction;
    if (next < 0 || next >= ctx.siblings.length) return false;
    const nextEl = taskElements.get(ctx.siblings[next].id);
    if (!nextEl) return false;
    setKeyboardNavTarget(nextEl, { select: false });
    return true;
  }

  /** Selected: ←→ reorder among siblings (subtree moves with the task). */
  function moveSelectedAmongSiblings(direction) {
    const selectedId = ui.selectedTaskId;
    if (!selectedId || !state?.root) return false;
    let movedNode = null;
    commit((s) => {
      const ctx = getSiblingContext(s.root, selectedId);
      if (!ctx) return;
      const next = ctx.index + direction;
      if (next < 0 || next >= ctx.siblings.length) return;
      movedNode = ctx.siblings[ctx.index];
      ctx.siblings.splice(ctx.index, 1);
      ctx.siblings.splice(next, 0, movedNode);
      reassignIdsAndRemapTta(s);
      ui.selectedTaskId = movedNode.id;
    });
    if (!movedNode) return false;
    selectTask(movedNode.id, { skipTextFocus: true });
    return true;
  }

  /**
   * Selected ↑ : outdent — become next sibling of current parent
   * (subtree stays attached). No-op for root or top-level children.
   */
  function outdentSelected() {
    const selectedId = ui.selectedTaskId;
    if (!selectedId || !state?.root || selectedId === state.root.id) return false;
    let movedNode = null;
    commit((s) => {
      const parent = findParentOf(s.root, selectedId);
      if (!parent || parent === s.root) return;
      const grandparent = findParentOf(s.root, parent.id);
      if (!grandparent) return;
      const node = findTask(s.root, selectedId);
      if (!node) return;
      const pIdx = parent.children.findIndex((c) => c.id === selectedId);
      if (pIdx < 0) return;
      parent.children.splice(pIdx, 1);
      const gIdx = grandparent.children.findIndex((c) => c.id === parent.id);
      if (gIdx < 0) return;
      grandparent.children.splice(gIdx + 1, 0, node);
      movedNode = node;
      reassignIdsAndRemapTta(s);
      ui.selectedTaskId = movedNode.id;
    });
    if (!movedNode) return false;
    selectTask(movedNode.id, { skipTextFocus: true });
    return true;
  }

  /**
   * Selected ↓ : indent — become last child of previous sibling
   * (subtree stays attached).
   */
  function indentSelected() {
    const selectedId = ui.selectedTaskId;
    if (!selectedId || !state?.root || selectedId === state.root.id) return false;
    let movedNode = null;
    commit((s) => {
      const ctx = getSiblingContext(s.root, selectedId);
      if (!ctx || ctx.index <= 0) return;
      const node = ctx.siblings[ctx.index];
      const prev = ctx.siblings[ctx.index - 1];
      ctx.siblings.splice(ctx.index, 1);
      if (!prev.children) prev.children = [];
      prev.children.push(node);
      movedNode = node;
      reassignIdsAndRemapTta(s);
      ui.selectedTaskId = movedNode.id;
    });
    if (!movedNode) return false;
    selectTask(movedNode.id, { skipTextFocus: true });
    return true;
  }

  function handleSelectedArrow(key) {
    if (!ui.selectedTaskId) return false;
    if (key === "ArrowLeft") return moveSelectedAmongSiblings(-1);
    if (key === "ArrowRight") return moveSelectedAmongSiblings(1);
    if (key === "ArrowUp") return outdentSelected();
    if (key === "ArrowDown") return indentSelected();
    return false;
  }

  function handleHorizontalArrow(key) {
    if (ui.selectedTaskId) return handleSelectedArrow(key);
    const direction = key === "ArrowLeft" ? -1 : key === "ArrowRight" ? 1 : 0;
    if (!direction) return false;
    if (ui.keyboardHoverId) return navigateSiblingHover(direction);
    return false;
  }

  function handleEnterOnComponent(evt) {
    if (evt.key !== "Enter" || evt.shiftKey) return false;
    const current =
      document.querySelector(".task.is-keyboard-hover") ||
      (ui.selectedTaskId ? taskElements.get(ui.selectedTaskId) : null);
    if (!current) return false;
    evt.preventDefault();
    if (evt.metaKey || evt.ctrlKey) {
      selectTask(current.dataset.taskId, { skipTextFocus: true });
      return true;
    }
    beginFieldEdit(current, "description");
    return true;
  }

  function wireDescriptionEditing(el, taskId) {
    el.addEventListener("mousedown", (evt) => {
      if (isModClick(evt)) {
        evt.preventDefault();
        selectTask(taskId);
      }
    });

    el.addEventListener("focus", () => {
      writeEditableText(el, el.dataset.full || readEditableText(el));
      startEditSession(
        el,
        () => {
          const node = findTask(state.root, taskId);
          return node?.title ?? el.dataset.full ?? "";
        },
        (value) => {
          const node = findTask(state.root, taskId);
          if (node) node.title = value;
          el.dataset.full = value;
        }
      );
      clearKeyboardHover();
      const taskEl = el.closest(".task");
      if (taskEl) taskEl.classList.remove("selected");
      ui.selectedTaskId = null;
    });

    el.addEventListener("blur", () => handleEditBlur(el));

    el.addEventListener("input", () => {
      el.dataset.full = readEditableText(el);
    });
  }

  // ---------- Render ----------

  function createTaskElement(task) {
    const taskDiv = document.createElement("div");
    taskDiv.className = "task";
    taskDiv.dataset.taskId = task.id;

    const taskMain = document.createElement("div");
    taskMain.className = "task-main";

    const taskId = document.createElement("div");
    taskId.className = "task-id";
    taskId.textContent = task.id;
    taskId.dataset.role = "id";

    const taskBox = document.createElement("div");
    taskBox.className = "task-box";

    const desc = document.createElement("div");
    desc.className = "desc-text";
    desc.contentEditable = "true";
    desc.spellcheck = false;
    desc.dataset.role = "description";
    desc.dataset.full = task.title;
    writeEditableText(desc, wrapText(task.title));
    wireDescriptionEditing(desc, task.id);

    taskBox.appendChild(desc);
    taskMain.appendChild(taskId);
    taskMain.appendChild(taskBox);
    taskDiv.appendChild(taskMain);

    // A click anywhere on a task selects the task, the text included (as in STPA); Enter edits the text.
    taskDiv.addEventListener("click", (e) => {
      if (e.target.closest(".desc-text") === document.activeElement) return; // a click in the text being edited
      const editing = document.activeElement;
      if (editing?.isContentEditable && !editing.contains(e.target)) editing.blur(); // a click elsewhere applies the edit
      e.stopPropagation();
      selectTask(task.id, { skipTextFocus: true });
    });

    taskElements.set(task.id, taskDiv);
    return taskDiv;
  }

  function buildConnectors() {
    if (!connectorsSvg || !state?.root) return;
    connectorsSvg.innerHTML = "";
    const hierarchyRect = hierarchyEl.getBoundingClientRect();

    taskElements.forEach((parentEl, parentId) => {
      const parentTask = findTask(state.root, parentId);
      if (!parentTask?.children?.length) return;

      const parentBox = parentEl.querySelector(".task-box")?.getBoundingClientRect();
      if (!parentBox) return;
      const parentCenterX = parentBox.left + parentBox.width / 2 - hierarchyRect.left;
      const parentBottom = parentBox.bottom - hierarchyRect.top;

      parentTask.children.forEach((child) => {
        const childEl = taskElements.get(child.id);
        if (!childEl) return;
        const childBox = childEl.querySelector(".task-box")?.getBoundingClientRect();
        if (!childBox) return;
        const childCenterX = childBox.left + childBox.width / 2 - hierarchyRect.left;
        const childTop = childBox.top - hierarchyRect.top;
        const midY = parentBottom + (childTop - parentBottom) / 2;

        const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
        path.setAttribute(
          "d",
          `M ${parentCenterX} ${parentBottom} L ${parentCenterX} ${midY} L ${childCenterX} ${midY} L ${childCenterX} ${childTop}`
        );
        path.setAttribute("class", "connector-line");
        connectorsSvg.appendChild(path);
      });
    });
  }

  function syncTextPanel() {
    if (!textInput || !state?.root) return;
    if (document.activeElement === textInput) return;
    syncingTextPanel = true;
    const next = treeToIndentedText(state.root);
    if (textInput.value !== next) {
      textInput.value = next;
      resetHistory(next);
    }
    syncingTextPanel = false;
  }

  function visibleColumns() {
    return (state?.meta?.columns || DEFAULT_COLUMNS)
      .slice()
      .sort((a, b) => a.order - b.order)
      .filter((c) => c.visible !== false);
  }

  function persistColumns() {
    try {
      localStorage.setItem(
        COLUMN_STORAGE_KEY,
        JSON.stringify(state.meta.columns || [])
      );
    } catch (_) {
      /* ignore */
    }
  }

  /** An empty row with the given analysis' columns (pass them: during import `state` is still the old analysis). */
  function emptyTtaRecord(taskId, columns = state?.meta?.columns) {
    const rec = { id: newRecordId(), taskId };
    (columns || DEFAULT_COLUMNS).forEach((c) => {
      if (c.id !== "taskStep") rec[c.id] = columnValue(c, "");
    });
    return rec;
  }

  /** Every HTA task appears in TTA (≥1 row); drop orphan records. */
  function ensureTtaCoversAllTasks(s) {
    if (!s?.root) return;
    if (!Array.isArray(s.ttaRecords)) s.ttaRecords = [];
    const tasks = collectLineMap(s.root);
    const ids = new Set(tasks.map((t) => t.id));
    s.ttaRecords = s.ttaRecords.filter((r) => ids.has(r.taskId));
    const have = new Set(s.ttaRecords.map((r) => r.taskId));
    tasks.forEach((t) => {
      if (!have.has(t.id)) {
        s.ttaRecords.push(emptyTtaRecord(t.id, s.meta?.columns));
        have.add(t.id);
      }
    });
  }

  function orderedTtaRows() {
    if (!state?.root) return [];
    const order = new Map();
    collectLineMap(state.root).forEach((entry, i) => order.set(entry.id, i));
    const records = [...(state.ttaRecords || [])].filter((r) => order.has(r.taskId));
    records.sort((a, b) => {
      const oa = order.get(a.taskId);
      const ob = order.get(b.taskId);
      if (oa !== ob) return oa - ob;
      return String(a.id).localeCompare(String(b.id));
    });
    return records;
  }

  function taskRefFor(taskId) {
    const node = findTask(state?.root, taskId);
    if (!node) return taskId || "";
    return `${node.id} ${node.title}`;
  }

  function renderTta() {
    if (!ttaThead || !ttaTbody || !state) return;
    const cols = visibleColumns();
    ttaThead.innerHTML = "";
    const trh = document.createElement("tr");
    cols.forEach((col) => {
      const th = document.createElement("th");
      th.dataset.col = col.id;
      th.className = "tta-col-head";
      th.textContent = col.label;
      th.title = `${col.description ? col.description + "\n\n" : ""}Click to edit the column`;
      th.tabIndex = 0;
      th.addEventListener("click", () => openColumnEditor(col.id));
      th.addEventListener("keydown", (e) => {
        if (e.key !== "Enter" && e.key !== " ") return;
        e.preventDefault();
        e.stopPropagation();
        openColumnEditor(col.id);
      });
      trh.appendChild(th);
    });
    const delHead = document.createElement("th");
    delHead.className = "tta-del-col";
    delHead.setAttribute("aria-label", "Delete row");
    trh.appendChild(delHead);
    ttaThead.appendChild(trh);

    ttaTbody.innerHTML = "";
    const rowsPerTask = new Map();
    (state.ttaRecords || []).forEach((r) => rowsPerTask.set(r.taskId, (rowsPerTask.get(r.taskId) || 0) + 1));
    orderedTtaRows().forEach((rec) => {
      const tr = document.createElement("tr");
      tr.dataset.recordId = rec.id;
      tr.dataset.taskId = rec.taskId;
      if (ui.selectedTaskId && rec.taskId === ui.selectedTaskId) {
        tr.classList.add("is-selected");
      }
      tr.addEventListener("click", (e) => {
        if (e.target.closest("[contenteditable], select, button")) return;
        selectTask(rec.taskId, { skipTextFocus: true });
        centerTaskInViewport(rec.taskId);
      });

      cols.forEach((col) => {
        const td = document.createElement("td");
        td.dataset.col = col.id;
        if (col.id === "taskStep") {
          td.className = "tta-task-ref";
          td.textContent = taskRefFor(rec.taskId);
        } else if (col.type === "select" && col.options) {
          const key = col.id;
          const choices = col.options;
          const sel = document.createElement("select");
          const blank = document.createElement("option");
          blank.value = "";
          blank.textContent = "—";
          if (!rec[key]) blank.selected = true;
          sel.appendChild(blank);
          choices.forEach((m) => {
            const opt = document.createElement("option");
            opt.value = m;
            opt.textContent = m;
            if (m === rec[key]) opt.selected = true;
            sel.appendChild(opt);
          });
          if (rec[key] && !choices.includes(rec[key])) {
            const opt = document.createElement("option");
            opt.value = rec[key];
            opt.selected = true;
            opt.textContent = rec[key];
            sel.appendChild(opt);
          }
          sel.addEventListener("change", () => {
            rec[key] = sel.value;
            commit(() => {});
          });
          td.appendChild(sel);
        } else if (col.type === "list") {
          const key = col.id;
          td.contentEditable = "true";
          td.spellcheck = false;
          td.textContent = [].concat(rec[key] || []).join(", ");
          td.addEventListener("blur", () => {
            rec[key] = readEditableText(td)
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean);
            commit(() => {});
          });
        } else {
          const key = col.id;
          td.contentEditable = "true";
          td.spellcheck = false;
          td.textContent = rec[key] || "";
          td.addEventListener("blur", () => {
            rec[key] = readEditableText(td);
            commit(() => {});
          });
        }
        tr.appendChild(td);
      });
      tr.appendChild(rowDeleteCell(rec, rowsPerTask.get(rec.taskId) > 1));
      ttaTbody.appendChild(tr);
    });

    renderColumnPicker();
  }

  /** ✕ at the end of a row (design principles 4.2): deletes the row, or clears it when it is the task's only row,
      since every task keeps at least one TTA row. No question asked: Ctrl/⌘+Z undoes it. */
  function rowDeleteCell(rec, canDelete) {
    const td = document.createElement("td");
    td.className = "tta-del-cell";
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "tta-row-del";
    btn.textContent = "✕";
    const task = taskRefFor(rec.taskId);
    btn.title = canDelete
      ? `Delete this row of ${task}`
      : `Clear this row (${task} keeps at least one row)`;
    btn.setAttribute("aria-label", canDelete ? `Delete row of ${task}` : `Clear row of ${task}`);
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      deleteTtaRow(rec.id);
    });
    td.appendChild(btn);
    return td;
  }

  function deleteTtaRow(recordId) {
    const rec = (state.ttaRecords || []).find((r) => r.id === recordId);
    if (!rec) return;
    const task = taskRefFor(rec.taskId);
    const others = state.ttaRecords.filter((r) => r.taskId === rec.taskId && r.id !== recordId).length;
    commit((s) => {
      if (others) {
        s.ttaRecords = s.ttaRecords.filter((r) => r.id !== recordId);
        return;
      }
      const row = s.ttaRecords.find((r) => r.id === recordId);
      (s.meta.columns || []).forEach((c) => {
        if (c.id !== "taskStep") row[c.id] = columnValue(c, "");
      });
    });
    showStatus(`${others ? "Row deleted" : "Row cleared"} (${task}). Ctrl/⌘+Z undoes it.`, "success");
  }

  function renderColumnPicker() {
    if (!columnPickerList || !state?.meta?.columns) return;
    columnPickerList.innerHTML = "";
    state.meta.columns
      .slice()
      .sort((a, b) => a.order - b.order)
      .forEach((col) => {
        const label = document.createElement("label");
        const cb = document.createElement("input");
        cb.type = "checkbox";
        cb.checked = col.visible !== false;
        cb.addEventListener("change", () => {
          col.visible = cb.checked;
          persistColumns();
          renderTta();
        });
        label.appendChild(cb);
        label.appendChild(document.createTextNode(col.label));
        if (col.description) label.title = col.description;
        const edit = document.createElement("button");
        edit.type = "button";
        edit.className = "col-edit";
        edit.textContent = "Edit…";
        edit.title = `Edit name and description of "${col.label}"`;
        edit.addEventListener("click", () => openColumnEditor(col.id));
        const row = document.createElement("div");
        row.className = "col-row";
        row.append(label, edit);
        columnPickerList.appendChild(row);
      });
  }

  // ---------- Column editor (name, description, custom columns) ----------

  const columnDialog = document.getElementById("column-dialog");
  const columnForm = document.getElementById("column-form");
  const columnLabelInput = document.getElementById("column-label");
  const columnDescInput = document.getElementById("column-description");
  const columnDeleteBtn = document.getElementById("column-delete");
  const columnDialogTitle = document.getElementById("column-dialog-title");
  let editingColumnId = null; // null while adding a new column

  /** Every column can be deleted except taskStep, the link to the HTA task. */
  const canDeleteColumn = (id) => id !== "taskStep";

  /** Column id made from the label: camelCase ASCII, unique, never a built-in or reserved record key. */
  function makeColumnId(label, columns) {
    const words = String(label)
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/[^A-Za-z0-9]+/g, " ")
      .trim()
      .split(" ")
      .filter(Boolean);
    let base = words
      .map((w, i) => (i ? w[0].toUpperCase() + w.slice(1).toLowerCase() : w.toLowerCase()))
      .join("");
    if (!base || /^[0-9]/.test(base)) base = `col${base}`;
    const taken = new Set([...(columns || []).map((c) => c.id), ...RESERVED_RECORD_KEYS]);
    let id = base;
    for (let n = 2; taken.has(id); n++) id = `${base}${n}`;
    return id;
  }

  function openColumnEditor(id) {
    if (!columnDialog || !state?.meta?.columns) return;
    const col = id ? state.meta.columns.find((c) => c.id === id) : null;
    if (id && !col) return;
    editingColumnId = col ? col.id : null;
    columnDialogTitle.textContent = col ? "Edit column" : "New column";
    columnLabelInput.value = col ? col.label : "";
    columnDescInput.value = col ? col.description || "" : "";
    columnDeleteBtn.hidden = !col || !canDeleteColumn(col.id);
    columnPicker?.classList.remove("open");
    columnDialog.showModal();
    columnLabelInput.focus();
    columnLabelInput.select();
  }

  function saveColumnEditor() {
    const label = columnLabelInput.value.trim();
    const description = columnDescInput.value.trim();
    if (!label) {
      showStatus("A column needs a name", "error");
      columnLabelInput.focus();
      return false;
    }
    const id = editingColumnId;
    commit((s) => {
      if (id) {
        const col = s.meta.columns.find((c) => c.id === id);
        if (!col) return;
        col.label = label;
        col.description = description;
        return;
      }
      const newId = makeColumnId(label, s.meta.columns);
      const order = Math.max(-1, ...s.meta.columns.map((c) => c.order)) + 1;
      s.meta.columns.push({ id: newId, label, description, visible: true, order, type: "text" });
      (s.ttaRecords || []).forEach((r) => {
        if (r[newId] === undefined) r[newId] = "";
      });
    });
    persistColumns();
    showStatus(id ? `Column "${label}" updated` : `Column "${label}" added`, "success");
    return true;
  }

  function deleteEditedColumn() {
    const id = editingColumnId;
    const col = id && state.meta.columns.find((c) => c.id === id);
    if (!col || !canDeleteColumn(id)) return;
    const filled = (state.ttaRecords || []).filter((r) => String(r[id] ?? "").trim()).length;
    const note = filled ? ` Its values in ${filled} row${filled === 1 ? "" : "s"} are removed too.` : "";
    if (!window.confirm(`Delete the column "${col.label}"?${note} (Ctrl/⌘+Z undoes it.)`)) return;
    columnDialog.close();
    commit((s) => {
      s.meta.columns = s.meta.columns.filter((c) => c.id !== id);
      (s.ttaRecords || []).forEach((r) => {
        delete r[id];
      });
    });
    persistColumns();
    showStatus(`Column "${col.label}" deleted`, "success");
  }

  columnForm?.addEventListener("submit", (e) => {
    if (e.submitter?.value === "cancel") return; // closes the dialog without saving
    e.preventDefault();
    if (saveColumnEditor()) columnDialog.close();
  });
  columnDeleteBtn?.addEventListener("click", deleteEditedColumn);
  // Keep keys typed in the dialog from reaching the editor's global shortcuts; Esc closes natively.
  columnDialog?.addEventListener("keydown", (e) => e.stopPropagation());

  function highlightTtaForTask(taskId) {
    if (!ttaTbody) return;
    let first = null;
    ttaTbody.querySelectorAll("tr").forEach((tr) => {
      const on = taskId && tr.dataset.taskId === taskId;
      tr.classList.toggle("is-selected", on);
      if (on && !first) first = tr;
    });
    if (first) {
      first.scrollIntoView({ block: "nearest", behavior: "smooth" });
    }
  }

  /** Scroll the HTA viewport so the task box is centred (used when a TTA row is clicked). */
  function centerTaskInViewport(taskId) {
    const el = taskElements.get(taskId);
    if (!el || !htaViewport) return;
    const box = el.querySelector(".task-box") || el;
    const v = htaViewport.getBoundingClientRect();
    const b = box.getBoundingClientRect();
    htaViewport.scrollTo({
      left: Math.max(0, htaViewport.scrollLeft + (b.left + b.width / 2) - (v.left + v.width / 2)),
      top: Math.max(0, htaViewport.scrollTop + (b.top + b.height / 2) - (v.top + v.height / 2)),
      behavior: "smooth",
    });
  }

  function applySelectionUI() {
    document.querySelectorAll(".task").forEach((el) => el.classList.remove("selected"));
    if (!ui.selectedTaskId) return;
    const el = taskElements.get(ui.selectedTaskId);
    if (el) el.classList.add("selected");
  }

  function render(s = state) {
    if (!hierarchyEl || !s?.root) return;
    taskElements.clear();
    Array.from(hierarchyEl.children).forEach((child) => {
      if (child.id !== "connectors") child.remove();
    });

    function renderNode(node, container) {
      const nodeGroup = document.createElement("div");
      nodeGroup.className = "node-group";

      const nodeDiv = document.createElement("div");
      nodeDiv.className = "node";
      nodeDiv.appendChild(createTaskElement(node));

      if (node.children?.length) {
        const childrenDiv = document.createElement("div");
        childrenDiv.className = "node-children";
        node.children.forEach((child) => {
          const childContainer = document.createElement("div");
          renderNode(child, childContainer);
          childrenDiv.appendChild(childContainer);
        });
        nodeGroup.appendChild(nodeDiv);
        nodeGroup.appendChild(childrenDiv);
      } else {
        nodeGroup.appendChild(nodeDiv);
      }
      container.appendChild(nodeGroup);
    }

    renderNode(s.root, hierarchyEl);
    applySelectionUI();
    applyKeyboardHoverUI();
    renderTta();
    setTimeout(buildConnectors, 50);
  }

  // ---------- Commit / apply ----------

  function snapshotState() {
    return JSON.parse(JSON.stringify(serializeState(state)));
  }

  function resetStateHistory() {
    if (!state) {
      stateHistory = [];
      stateHistoryIndex = -1;
      return;
    }
    stateHistory = [snapshotState()];
    stateHistoryIndex = 0;
  }

  function recordStateHistory() {
    if (isUndoRedo || !state) return;
    const snap = snapshotState();
    const prev = stateHistory[stateHistoryIndex];
    if (prev && JSON.stringify(prev) === JSON.stringify(snap)) return;
    stateHistory = stateHistory.slice(0, stateHistoryIndex + 1);
    stateHistory.push(snap);
    stateHistoryIndex = stateHistory.length - 1;
    if (stateHistory.length > HISTORY_LIMIT) {
      stateHistory.shift();
      stateHistoryIndex -= 1;
    }
  }

  function undoState() {
    if (stateHistoryIndex <= 0) {
      showStatus("Nothing to undo", "error");
      return;
    }
    isUndoRedo = true;
    stateHistoryIndex -= 1;
    applyState(JSON.parse(JSON.stringify(stateHistory[stateHistoryIndex])));
    isUndoRedo = false;
    showStatus("Undo", "success");
  }

  function redoState() {
    if (stateHistoryIndex < 0 || stateHistoryIndex >= stateHistory.length - 1) {
      showStatus("Nothing to redo", "error");
      return;
    }
    isUndoRedo = true;
    stateHistoryIndex += 1;
    applyState(JSON.parse(JSON.stringify(stateHistory[stateHistoryIndex])));
    isUndoRedo = false;
    showStatus("Redo", "success");
  }

  function applyState(next) {
    ui.selectedTaskId = null;
    clearKeyboardHover();
    if (!next.ttaRecords) next.ttaRecords = [];
    if (!next.meta) next.meta = {};
    if (!next.meta.columns) next.meta.columns = defaultColumns();
    ensureTtaCoversAllTasks(next);
    state = next;
    setTheme(state.meta?.theme || "light");
    render(state);
    syncTextPanel();
    updateToolbarEnabled();
    if (!isUndoRedo) resetStateHistory();
  }

  function commit(mutator) {
    if (!state) state = hydrateFromDom();
    if (!state.ttaRecords) state.ttaRecords = [];
    if (!state.meta) state.meta = { theme: "light" };
    if (!state.meta.columns) state.meta.columns = defaultColumns();
    mutator(state);
    ensureTtaCoversAllTasks(state);
    const warnings = validateState(state);
    warnings.forEach((w) => console.warn("[HTA]", w));
    render(state);
    syncTextPanel();
    updateToolbarEnabled();
    recordStateHistory();
  }

  function loadState(raw) {
    const normalized = normalizeImportedState(raw);
    const { errors, warnings } = validateImportState(normalized);
    if (errors.length) {
      const msg = formatImportValidationMessage(errors, warnings);
      window.alert(msg);
      showStatus("File not opened", "error");
      return false;
    }
    if (warnings.length) {
      const ok = window.confirm(
        `${formatImportValidationMessage([], warnings)}\n\nOpen anyway?`
      );
      if (!ok) return false;
    }
    applyState(normalized);
    markSaved();
    showStatus("Analysis opened", "success");
    return true;
  }

  /**
   * Replace the tree and TTA records (used by the AI panel). Ids are renumbered from the tree
   * position and ttaRecords.taskId follows; theme stays, and so do the columns unless others are given. Recorded in undo
   * history.
   */
  function replaceState(raw) {
    const { errors } = validateImportState({ root: raw?.root });
    if (errors.length) throw new Error(formatImportValidationMessage(errors, []));
    const given = Array.isArray(raw?.meta?.columns) && raw.meta.columns.length > 0 ? normalizeColumns(raw.meta.columns) : null;
    // A patch carries the whole analysis, so the columns are given even when it leaves them as they were. Only a real
    // change is saved for later analyses without columns of their own.
    const columnsChange = !!given && JSON.stringify(given) !== JSON.stringify(normalizeColumns(state.meta.columns));
    commit((s) => {
      s.root = cloneNode(raw.root);
      // Without given columns the analysis keeps its own.
      if (given) s.meta.columns = given;
      // The analysis' columns decide the shape of each row; fields of other columns are kept.
      s.ttaRecords = normalizeTtaRecords(raw.ttaRecords, s.meta.columns);
      reassignIdsAndRemapTta(s);
      if (ui.selectedTaskId && !findTask(s.root, ui.selectedTaskId)) ui.selectedTaskId = null;
    });
    if (columnsChange) persistColumns();
    applySelectionUI();
  }

  // ---------- Selection (id ↔ line) ----------

  function selectTextLineForTask(taskId) {
    if (!textInput || !state?.root) return;
    const lineMap = collectLineMap(state.root);
    const index = lineMap.findIndex((entry) => entry.id === taskId);
    if (index < 0) return;

    const lines = textInput.value.split("\n");
    // Align with non-empty lines used by parse — walk raw lines skipping blanks
    let nonEmptyIdx = -1;
    let rawLineIndex = -1;
    for (let i = 0; i < lines.length; i++) {
      if (!lines[i].trim()) continue;
      nonEmptyIdx += 1;
      if (nonEmptyIdx === index) {
        rawLineIndex = i;
        break;
      }
    }
    if (rawLineIndex < 0) return;

    const startPos =
      lines.slice(0, rawLineIndex).join("\n").length + (rawLineIndex > 0 ? 1 : 0);
    const endPos = startPos + lines[rawLineIndex].length;
    textInput.focus();
    textInput.setSelectionRange(startPos, endPos);
    const lineHeight = parseInt(window.getComputedStyle(textInput).lineHeight, 10) || 20;
    textInput.scrollTop = Math.max(0, rawLineIndex * lineHeight - textInput.clientHeight / 2);
  }

  function selectTask(taskId, { skipTextFocus = false } = {}) {
    clearKeyboardHover();
    ui.selectedTaskId = taskId;
    applySelectionUI();
    highlightTtaForTask(taskId);
    if (!skipTextFocus) selectTextLineForTask(taskId);
    updateToolbarEnabled();
  }

  function clearSelection() {
    ui.selectedTaskId = null;
    clearKeyboardHover();
    applySelectionUI();
    highlightTtaForTask(null);
    updateToolbarEnabled();
  }

  function activeTaskId() {
    return ui.selectedTaskId || ui.keyboardHoverId || null;
  }

  function updateToolbarEnabled() {
    const id = activeTaskId();
    const siblingBtn = document.querySelector('[data-action="addSibling"]');
    if (siblingBtn) siblingBtn.disabled = !id || id === state?.root?.id;
  }

  function collectSubtreeIds(node, out = []) {
    if (!node) return out;
    out.push(node.id);
    (node.children || []).forEach((c) => collectSubtreeIds(c, out));
    return out;
  }

  function addChildTask() {
    const id = activeTaskId() || state?.root?.id;
    if (!id || !state?.root) return;
    let created = null;
    commit((s) => {
      const parent = findTask(s.root, id);
      if (!parent) return;
      if (!parent.children) parent.children = [];
      created = {
        id: "tmp",
        title: "New task",
        level: (parent.level || 0) + 1,
        children: [],
      };
      parent.children.push(created);
      reassignIdsAndRemapTta(s);
    });
    if (created) selectTask(created.id, { skipTextFocus: true });
  }

  function addSiblingTask() {
    const id = activeTaskId();
    if (!id || !state?.root || id === state.root.id) {
      showStatus("Root has no sibling", "error");
      return;
    }
    let created = null;
    commit((s) => {
      const parent = findParentOf(s.root, id);
      if (!parent) return;
      const idx = parent.children.findIndex((c) => c.id === id);
      if (idx < 0) return;
      created = {
        id: "tmp",
        title: "New task",
        level: (parent.level || 0) + 1,
        children: [],
      };
      parent.children.splice(idx + 1, 0, created);
      reassignIdsAndRemapTta(s);
    });
    if (created) selectTask(created.id, { skipTextFocus: true });
  }

  function duplicateTask() {
    const id = activeTaskId();
    if (!id || !state?.root) return;
    if (id === state.root.id) {
      showStatus("Duplicate root is not supported", "error");
      return;
    }
    let dupRoot = null;
    commit((s) => {
      const parent = findParentOf(s.root, id);
      const node = findTask(s.root, id);
      if (!parent || !node) return;
      const idx = parent.children.findIndex((c) => c.id === id);
      if (idx < 0) return;

      function cloneFresh(src) {
        return {
          id: "tmp",
          title: src.title,
          level: src.level,
          children: (src.children || []).map(cloneFresh),
          _srcId: src.id,
        };
      }

      dupRoot = cloneFresh(node);
      parent.children.splice(idx + 1, 0, dupRoot);

      const copies = [];
      function collectCopies(n) {
        (s.ttaRecords || []).forEach((r) => {
          if (r.taskId === n._srcId) {
            copies.push({
              ...JSON.parse(JSON.stringify(r)),
              id: newRecordId(),
              taskId: null,
              _bind: n,
            });
          }
        });
        (n.children || []).forEach(collectCopies);
      }
      collectCopies(dupRoot);

      reassignIdsAndRemapTta(s);

      copies.forEach((c) => {
        c.taskId = c._bind.id;
        delete c._bind;
      });
      s.ttaRecords = [...(s.ttaRecords || []), ...copies];

      function scrub(n) {
        delete n._srcId;
        (n.children || []).forEach(scrub);
      }
      scrub(s.root);
      dupRoot = parent.children[idx + 1];
    });
    if (dupRoot) selectTask(dupRoot.id, { skipTextFocus: true });
  }

  function deleteSelectedTask() {
    const id = ui.selectedTaskId;
    if (!id || !state?.root) return;
    if (id === state.root.id) {
      showStatus("Cannot delete root task", "error");
      return;
    }
    commit((s) => {
      const parent = findParentOf(s.root, id);
      const node = findTask(s.root, id);
      if (!parent || !node) return;
      const removed = new Set(collectSubtreeIds(node));
      parent.children = parent.children.filter((c) => c.id !== id);
      s.ttaRecords = (s.ttaRecords || []).filter((r) => !removed.has(r.taskId));
      reassignIdsAndRemapTta(s);
    });
    clearSelection();
  }

  function addTtaRow() {
    const taskId = activeTaskId();
    if (!taskId) {
      showStatus("Select a task first", "error");
      return;
    }
    commit((s) => {
      if (!s.ttaRecords) s.ttaRecords = [];
      s.ttaRecords.push(emptyTtaRecord(taskId, s.meta?.columns));
    });
    selectTask(taskId, { skipTextFocus: true });
  }

  function toggleColumnPicker() {
    columnPicker?.classList.toggle("open");
  }

  /** The HEI columns come back with their default name, description, type and order (with empty values where they
      were deleted); other columns stay, after them. */
  function resetColumns() {
    if (!state) return;
    commit((s) => {
      const heiIds = new Set(DEFAULT_COLUMNS.map((c) => c.id));
      const others = (s.meta.columns || [])
        .filter((c) => !heiIds.has(c.id))
        .sort((a, b) => a.order - b.order);
      s.meta.columns = [
        ...defaultColumns(),
        ...others.map((c, i) => ({ ...c, visible: true, order: DEFAULT_COLUMNS.length + i })),
      ];
      s.ttaRecords = normalizeTtaRecords(s.ttaRecords, s.meta.columns);
    });
    persistColumns();
    showStatus("HEI columns restored", "success");
  }

  // ---------- Text history ----------

  function resetHistory(value) {
    history = [value];
    historyIndex = 0;
  }

  function saveHistory() {
    if (isUndoRedo || syncingTextPanel) return;
    history = history.slice(0, historyIndex + 1);
    history.push(textInput.value);
    historyIndex += 1;
    if (history.length > HISTORY_LIMIT) {
      history.shift();
      historyIndex -= 1;
    }
  }

  function scheduleCommitFromText() {
    if (updateTimeout) clearTimeout(updateTimeout);
    updateTimeout = setTimeout(() => {
      commitFromText();
    }, UPDATE_DEBOUNCE_MS);
  }

  function commitFromText() {
    const text = textInput.value;
    if (!text.trim()) {
      showStatus("Please enter some text", "error");
      return;
    }
    const root = parseHierarchy(text);
    if (!root) {
      showStatus("Failed to parse hierarchy", "error");
      return;
    }
    commit((s) => {
      s.root = root;
    });
    showStatus("Hierarchy updated", "success");
  }

  function undoText() {
    if (historyIndex <= 0) return;
    isUndoRedo = true;
    historyIndex -= 1;
    textInput.value = history[historyIndex];
    isUndoRedo = false;
    scheduleCommitFromText();
  }

  function redoText() {
    if (historyIndex >= history.length - 1) return;
    isUndoRedo = true;
    historyIndex += 1;
    textInput.value = history[historyIndex];
    isUndoRedo = false;
    scheduleCommitFromText();
  }

  function undo() {
    if (textInput && document.activeElement === textInput) {
      undoText();
      return;
    }
    undoState();
  }

  function redo() {
    if (textInput && document.activeElement === textInput) {
      redoText();
      return;
    }
    redoState();
  }

  function getLineStart(text, pos) {
    let start = pos;
    while (start > 0 && text[start - 1] !== "\n") start -= 1;
    return start;
  }

  function getLineEnd(text, pos) {
    let end = pos;
    while (end < text.length && text[end] !== "\n") end += 1;
    return end;
  }

  // ---------- Import / export ----------

  /* "$comment" at the top of a saved file (design principles 4.15): the format and its limits, for a person or an AI that
     writes the file without knowing the tool. It is ignored when the file is opened. */
  const FORMAT_NOTE = [
    "HFA HTA + TTA analysis, version 1. This $comment is ignored when the file is opened.",
    "root is the top task: { id, title, children: [tasks] }. title is a non-empty text; there is no length limit. Ids are given by the tool (1, 1.1, 1.2, 1.2.1 …) and are renumbered from the tree when the file is opened.",
    "ttaRecords are the TTA rows: { id, taskId, <one field per column> }. taskId is the id of the task the row analyses, in the tool's numbering, so that it still matches after opening. A task without a row gets an empty one when the file is opened.",
    "meta.columns describe the TTA columns: { id, label, visible, order, type, description, options }. type \"text\" is a text, \"list\" is an array of texts, and \"select\" is one of the column's options. The column taskStep is the link to the task and has no field in the rows. A column's description says what to write in it.",
    `The default select column externalErrorMode takes one of: ${EXTERNAL_ERROR_MODES.map((m) => `"${m}"`).join(", ")}.`,
  ];

  function exportStateToFile() {
    const payload = { $comment: FORMAT_NOTE, ...serializeState() };
    const blob = new Blob([JSON.stringify(payload, null, 2)], {
      type: "application/json",
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "hta-tta.json";
    a.click();
    URL.revokeObjectURL(url);
    markSaved();
    showStatus("Analysis saved", "success");
  }

  function csvEscape(value) {
    const s = String(value ?? "");
    if (/[",\n\r\t]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
    return s;
  }

  /**
   * Excel-friendly CSV with tab-indented Outline for SmartArt:
   * Depth tabs + full ID + title (e.g. "\t1.1 Set Speed").
   * One row per TTA record; all HTA tasks included via ensureTtaCoversAllTasks.
   */
  function buildTtaCsv(s = state) {
    if (!s?.root) return "";
    ensureTtaCoversAllTasks(s);
    const order = new Map();
    collectLineMap(s.root).forEach((entry, i) => order.set(entry.id, i));
    const records = [...(s.ttaRecords || [])].filter((r) => order.has(r.taskId));
    records.sort((a, b) => {
      const oa = order.get(a.taskId);
      const ob = order.get(b.taskId);
      if (oa !== ob) return oa - ob;
      return String(a.id).localeCompare(String(b.id));
    });
    const dataCols = (s.meta?.columns || DEFAULT_COLUMNS)
      .slice()
      .sort((a, b) => a.order - b.order)
      .filter((c) => c.id !== "taskStep");
    const headers = ["Depth", "ID", "Title", "Outline", ...dataCols.map((c) => c.label)];
    const lines = [headers.map(csvEscape).join(",")];
    records.forEach((rec) => {
      const node = findTask(s.root, rec.taskId);
      const id = node?.id || rec.taskId || "";
      const title = node?.title || "";
      const depth =
        typeof node?.level === "number"
          ? node.level
          : Math.max(0, String(id).split(".").length - 1);
      // Tabs encode hierarchy; full ID is written out for SmartArt / Excel
      const outline = `${"\t".repeat(depth)}${id} ${title}`.trimEnd();
      lines.push(
        [
          depth,
          id,
          title,
          outline,
          ...dataCols.map((c) => {
            const v = rec[c.id];
            return Array.isArray(v) ? v.join("; ") : v || "";
          }),
        ]
          .map(csvEscape)
          .join(",")
      );
    });
    return lines.join("\r\n");
  }

  function exportTtaCsv() {
    if (!state?.root) {
      showStatus("Nothing to export", "error");
      return;
    }
    const csv = buildTtaCsv(state);
    // BOM so Excel recognizes UTF-8
    const blob = new Blob(["\uFEFF" + csv], {
      type: "text/csv;charset=utf-8",
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "hta-tta.csv";
    a.click();
    URL.revokeObjectURL(url);
    showStatus("Exported TTA CSV (Excel / SmartArt Outline)", "success");
  }

  /** Open… asks first when there are unsaved changes (design principles 4.4). */
  async function importStateFromFile() {
    if (hasUnsavedChanges() && !(await askAboutUnsaved("Opening a file replaces the analysis."))) return;
    importFileInput?.click();
  }

  // ---------- Unsaved changes and New (design principles 4.3, 4.4) ----------

  let savedFingerprint = null;
  const fingerprint = (s = state) =>
    JSON.stringify({ root: s?.root, ttaRecords: s?.ttaRecords, columns: s?.meta?.columns });
  /** The analysis as it was when it was last opened, saved or created counts as saved. */
  function markSaved() {
    savedFingerprint = fingerprint();
  }
  function hasUnsavedChanges() {
    return !!state && fingerprint() !== savedFingerprint;
  }

  /** A small modal with the given buttons; resolves to the value of the button pressed ("" on Esc). */
  function choose({ title, message, buttons }) {
    return new Promise((resolve) => {
      const dlg = document.createElement("dialog");
      dlg.className = "help-dialog confirm-dialog";
      const h = document.createElement("h2");
      h.textContent = title;
      const p = document.createElement("p");
      p.textContent = message;
      const row = document.createElement("div");
      row.className = "confirm-actions";
      buttons.forEach(([value, label]) => {
        const b = document.createElement("button");
        b.type = "button";
        b.className = "action-btn";
        b.value = value;
        b.textContent = label;
        b.addEventListener("click", () => dlg.close(value));
        row.appendChild(b);
      });
      dlg.append(h, p, row);
      dlg.addEventListener("keydown", (e) => e.stopPropagation());
      dlg.addEventListener("close", () => {
        resolve(dlg.returnValue || "");
        dlg.remove();
      });
      document.body.appendChild(dlg);
      dlg.showModal();
      row.lastElementChild?.focus();
    });
  }

  /** Unsaved changes: Save (then go on), Don't save (go on) or Cancel. Resolves true to go on. */
  async function askAboutUnsaved(what) {
    const answer = await choose({
      title: "Unsaved changes",
      message: `The analysis has changes that are not saved. ${what}`,
      buttons: [["cancel", "Cancel"], ["discard", "Don't save"], ["save", "Save"]],
    });
    if (answer === "save") exportStateToFile();
    return answer === "save" || answer === "discard";
  }

  /** A minimal, generic analysis that uses the whole structure: goal, sub-tasks, operations, the HEI columns
      with their descriptions, one filled-in row and empty rows for the other tasks. */
  function exampleAnalysis() {
    return {
      columns: defaultColumns(),
      root: {
        id: "1", title: "Reach the overall goal",
        children: [
          { id: "1.1", title: "Prepare", children: [
            { id: "1.1.1", title: "Check the conditions", children: [] },
            { id: "1.1.2", title: "Set up the equipment", children: [] },
          ] },
          { id: "1.2", title: "Carry out the task", children: [] },
        ],
      },
      ttaRecords: [
        { id: "r1", taskId: "1.1.1", externalErrorMode: "Omission", recovery: "Noticed at the next check (1.2)",
          consequence: "The task starts under the wrong conditions", humanErrorType: "Lapse", psf: ["Time pressure"],
          comments: "Example row: replace it with your own analysis." },
      ],
    };
  }

  /** New: replaces the analysis with the example after asking; Ctrl/⌘+Z undoes it. Clears the AI conversation. */
  async function newAnalysis() {
    if (hasUnsavedChanges()) {
      if (!(await askAboutUnsaved("New replaces the analysis with a small example."))) return;
    } else {
      const answer = await choose({
        title: "New analysis",
        message: "Replace the analysis with a small example that shows the whole structure? Ctrl/⌘+Z undoes it.",
        buttons: [["cancel", "Cancel"], ["new", "New"]],
      });
      if (answer !== "new") return;
    }
    const ex = exampleAnalysis();
    ui.selectedTaskId = null;
    commit((s) => {
      s.root = cloneNode(ex.root);
      s.meta.columns = ex.columns;
      s.ttaRecords = normalizeTtaRecords(ex.ttaRecords, ex.columns);
      reassignIdsAndRemapTta(s);
    });
    persistColumns();
    markSaved();
    window.HTAAssist?.clear?.();
    showStatus("New analysis: a small example. Ctrl/⌘+Z undoes it.", "success");
  }

  // ---------- Actions / keyboard ----------

  const actions = {
    setThemeLight: () => setTheme("light"),
    setThemeDark: () => setTheme("dark"),
    toggleTheme: () => setTheme(document.body.dataset.theme === "dark" ? "light" : "dark"),
    undo: () => undoState(),
    exportState: () => exportStateToFile(),
    exportTtaCsv: () => exportTtaCsv(),
    importState: () => importStateFromFile(),
    newAnalysis: () => newAnalysis(),
    addChild: () => addChildTask(),
    addSibling: () => addSiblingTask(),
    duplicateTask: () => duplicateTask(),
    addTtaRow: () => addTtaRow(),
    toggleColumnPicker: () => toggleColumnPicker(),
    resetColumns: () => resetColumns(),
    addColumn: () => openColumnEditor(null),
    toggleHelp: () => {
      const dlg = document.getElementById("help-dialog");
      if (!dlg) return;
      if (dlg.open) dlg.close();
      else dlg.showModal();
    },
    closeHelp: () => document.getElementById("help-dialog")?.close(),
  };

  function runAction(name) {
    const fn = actions[name];
    if (fn) fn();
  }

  // ---------- Wire events ----------

  document.querySelectorAll("[data-action]").forEach((btn) => {
    btn.addEventListener("click", () => runAction(btn.dataset.action));
  });

  // Modal help: keep keys from reaching the editor's global shortcuts; Esc closes natively.
  document.getElementById("help-dialog")?.addEventListener("keydown", (e) => {
    e.stopPropagation();
    if (e.key === "?") {
      e.preventDefault();
      actions.closeHelp();
    }
  });

  importFileInput?.addEventListener("change", async () => {
    const file = importFileInput.files?.[0];
    importFileInput.value = "";
    if (!file) return;
    try {
      const text = await file.text();
      const raw = JSON.parse(text);
      loadState(raw);
    } catch (err) {
      window.alert(`Could not open the file: ${err.message}`);
      showStatus("File not opened", "error");
    }
  });

  hierarchyEl?.addEventListener("click", (e) => {
    if (isPanning || spacePanArmed) return;
    if (e.target.id === "hierarchy" || e.target.id === "connectors") {
      clearSelection();
    }
  });

  // The mouse sets the indication on the task under it (a real movement only: a scroll under a still pointer does not).
  let lastPointer = [NaN, NaN];
  hierarchyEl?.addEventListener("mousemove", (e) => {
    if (e.clientX === lastPointer[0] && e.clientY === lastPointer[1]) return;
    lastPointer = [e.clientX, e.clientY];
    if (isPanning || isSplitResizing) return;
    const id = e.target.closest(".task")?.dataset.taskId || null;
    if (id !== ui.keyboardHoverId) setIndicated(id);
  });
  hierarchyEl?.addEventListener("mouseleave", () => { if (ui.keyboardHoverId) setIndicated(null); });

  // The mouse does not put a caret in a task's text unless it is being edited; Enter does that.
  hierarchyEl?.addEventListener("mousedown", (e) => {
    swallowNextClick = false;
    const had = document.activeElement;
    const taskEl = e.target.closest(".task");
    const editing = had?.isContentEditable && hierarchyEl.contains(had) ? had : null;
    if (editing && taskEl && !editing.contains(e.target)) {
      // A click on another task while a text is edited: confirm the edit and select the clicked task now. The redraw that follows
      // the edit replaces the task elements, so a later click would find its target gone.
      e.preventDefault();
      const id = taskEl.dataset.taskId;
      editing.blur();
      selectTask(id, { skipTextFocus: true });
      swallowNextClick = true; // only the click of this press; the next mousedown clears it
      return;
    }
    const field = e.target.closest(".desc-text");
    if (field && field !== had) {
      e.preventDefault();
      // Focus leaves whatever had it (a draft in the AI panel stays but loses the keys), so that Enter after the click
      // means "edit this task" and not "send the AI question".
      if (had && had !== document.body && had.blur) had.blur();
    }
  });
  let swallowNextClick = false;
  hierarchyEl?.addEventListener("click", (e) => {
    if (swallowNextClick) { swallowNextClick = false; e.stopPropagation(); e.preventDefault(); }
  }, true);

  function isTypingTarget(el) {
    if (!el) return false;
    if (el.isContentEditable) return true;
    const tag = el.tagName;
    return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
  }

  function setSpacePanArmed(armed) {
    spacePanArmed = armed;
    htaViewport?.classList.toggle("is-space-pan", armed);
    if (!armed && isPanning) endPan();
  }

  function beginPan(clientX, clientY) {
    if (!htaViewport) return;
    isPanning = true;
    panLast = { x: clientX, y: clientY };
    htaViewport.classList.add("is-panning");
  }

  function movePan(clientX, clientY) {
    if (!isPanning || !htaViewport) return;
    const dx = clientX - panLast.x;
    const dy = clientY - panLast.y;
    panLast = { x: clientX, y: clientY };
    htaViewport.scrollLeft -= dx;
    htaViewport.scrollTop -= dy;
  }

  function endPan() {
    if (!isPanning) return;
    isPanning = false;
    htaViewport?.classList.remove("is-panning");
    ignoreClickAfterPan = true;
  }

  htaViewport?.addEventListener(
    "click",
    (e) => {
      if (!ignoreClickAfterPan) return;
      ignoreClickAfterPan = false;
      e.preventDefault();
      e.stopPropagation();
    },
    true
  );

  htaViewport?.addEventListener("mousedown", (e) => {
    if (!spacePanArmed || e.button !== 0) return;
    e.preventDefault();
    beginPan(e.clientX, e.clientY);
  });

  window.addEventListener("mousemove", (e) => {
    if (isPanning) {
      e.preventDefault();
      movePan(e.clientX, e.clientY);
    }
  });

  window.addEventListener("mouseup", () => {
    endPan();
    endSplitResize();
  });

  function clampSplitPct(pct) {
    return Math.min(SPLIT_MAX_PCT, Math.max(SPLIT_MIN_PCT, pct));
  }

  function applySplitPct(pct) {
    const value = `${clampSplitPct(pct)}%`;
    document.documentElement.style.setProperty("--hta-split", value);
    if (htaPanel) {
      htaPanel.style.flex = `0 0 ${value}`;
      htaPanel.style.width = value;
    }
  }

  function loadSplitPct() {
    const raw = localStorage.getItem(SPLIT_STORAGE_KEY);
    const pct = raw != null ? Number(raw) : SPLIT_DEFAULT_PCT;
    applySplitPct(Number.isFinite(pct) ? pct : SPLIT_DEFAULT_PCT);
  }

  function saveSplitPct(pct) {
    localStorage.setItem(SPLIT_STORAGE_KEY, String(clampSplitPct(pct)));
  }

  function beginSplitResize() {
    if (!mainContent || !htaPanel) return;
    isSplitResizing = true;
    document.body.classList.add("is-split-resizing");
    splitResizer?.classList.add("is-dragging");
  }

  function moveSplitResize(clientX) {
    if (!isSplitResizing || !mainContent) return;
    const rect = mainContent.getBoundingClientRect();
    if (rect.width <= 0) return;
    const pct = ((clientX - rect.left) / rect.width) * 100;
    applySplitPct(pct);
  }

  function endSplitResize() {
    if (!isSplitResizing) return;
    isSplitResizing = false;
    document.body.classList.remove("is-split-resizing");
    splitResizer?.classList.remove("is-dragging");
    const raw = getComputedStyle(document.documentElement)
      .getPropertyValue("--hta-split")
      .trim()
      .replace("%", "");
    const pct = Number(raw);
    if (Number.isFinite(pct)) saveSplitPct(pct);
    buildConnectors();
  }

  splitResizer?.addEventListener("mousedown", (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    beginSplitResize();
    moveSplitResize(e.clientX);
  });

  window.addEventListener("mousemove", (e) => {
    if (isSplitResizing) {
      e.preventDefault();
      moveSplitResize(e.clientX);
    }
  });

  splitResizer?.addEventListener("keydown", (e) => {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    e.preventDefault();
    const raw = getComputedStyle(document.documentElement)
      .getPropertyValue("--hta-split")
      .trim()
      .replace("%", "");
    let pct = Number(raw);
    if (!Number.isFinite(pct)) pct = SPLIT_DEFAULT_PCT;
    pct += e.key === "ArrowLeft" ? -2 : 2;
    applySplitPct(pct);
    saveSplitPct(pct);
    buildConnectors();
  });

  textInput?.addEventListener("keydown", (e) => {
    const start = e.target.selectionStart;
    const end = e.target.selectionEnd;
    const value = e.target.value;

    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key === "z") {
      e.preventDefault();
      undo();
      return;
    }
    if ((e.ctrlKey || e.metaKey) && (e.key === "y" || (e.shiftKey && e.key === "z"))) {
      e.preventDefault();
      redo();
      return;
    }

    if (e.shiftKey && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
      e.preventDefault();
      if (selectionAnchor === null) {
        selectionAnchor = getLineStart(value, start);
        currentLinePosition = selectionAnchor;
      }
      if (e.key === "ArrowUp") {
        if (currentLinePosition > 0) {
          currentLinePosition = getLineStart(value, currentLinePosition - 1);
        }
      } else {
        const lineEnd = getLineEnd(value, currentLinePosition);
        if (lineEnd < value.length && value[lineEnd] === "\n") {
          currentLinePosition = lineEnd + 1;
        } else if (lineEnd < value.length) {
          currentLinePosition = lineEnd;
        }
      }
      let newStart;
      let newEnd;
      if (currentLinePosition < selectionAnchor) {
        newStart = currentLinePosition;
        newEnd = getLineEnd(value, selectionAnchor);
      } else {
        newStart = selectionAnchor;
        newEnd = getLineEnd(value, currentLinePosition);
      }
      e.target.selectionStart = newStart;
      e.target.selectionEnd = newEnd;
      return;
    }

    if (!e.shiftKey || (e.key !== "ArrowUp" && e.key !== "ArrowDown")) {
      selectionAnchor = null;
      currentLinePosition = null;
    }

    if (e.key === "Tab") {
      e.preventDefault();
      const lineStart = getLineStart(value, start);
      const lineEnd = getLineEnd(value, end);
      const selectedText = value.substring(lineStart, lineEnd);
      const lines = selectedText.split("\n");
      let newText;
      let offset;
      if (e.shiftKey) {
        newText = lines.map((line) => (line.startsWith("\t") ? line.slice(1) : line)).join("\n");
        offset = selectedText.length - newText.length;
      } else {
        newText = lines.map((line) => `\t${line}`).join("\n");
        offset = newText.length - selectedText.length;
      }
      e.target.value = value.substring(0, lineStart) + newText + value.substring(lineEnd);
      if (start === end) {
        const newCursorPos = e.shiftKey ? Math.max(lineStart, start - 1) : start + 1;
        e.target.selectionStart = e.target.selectionEnd = newCursorPos;
      } else {
        e.target.selectionStart = lineStart;
        e.target.selectionEnd = e.shiftKey ? lineEnd - offset : lineEnd + offset;
      }
      saveHistory();
      scheduleCommitFromText();
    }
  });

  textInput?.addEventListener("input", () => {
    if (syncingTextPanel) return;
    saveHistory();
    scheduleCommitFromText();
  });

  textInput?.addEventListener("mousedown", () => {
    selectionAnchor = null;
    currentLinePosition = null;
  });
  textInput?.addEventListener("click", () => {
    selectionAnchor = null;
    currentLinePosition = null;
  });

  document.addEventListener(
    "keydown",
    (e) => {
      if (e.key === "Tab") blurNavigation = "tab";
    },
    true
  );

  document.addEventListener("keydown", (e) => {
    const active = document.activeElement;
    const mod = e.metaKey || e.ctrlKey;

    // Undo / redo (Cmd/Ctrl+Z, Cmd/Ctrl+Shift+Z, Cmd/Ctrl+Y)
    // While a task's text is edited, Ctrl/⌘+Z is the field's own undo; the app's history would replace the tasks under the field.
    const editingText = !!active?.isContentEditable;
    if (mod && !e.altKey && !editingText && e.key.toLowerCase() === "z") {
      e.preventDefault();
      if (e.shiftKey) redo();
      else undo();
      return;
    }
    if (mod && !e.altKey && !editingText && e.key.toLowerCase() === "y") {
      e.preventDefault();
      redo();
      return;
    }

    if (active?.isContentEditable && hierarchyEl?.contains(active)) {
      if (e.key === "Escape") {
        e.preventDefault();
        const taskId = active.closest(".task")?.dataset.taskId;
        blurNavigation = "cancel";
        cancelEditSession();
        active.blur();
        blurNavigation = null;
        if (taskId) {
          const el = taskElements.get(taskId);
          if (el) setKeyboardNavTarget(el, { select: false });
        }
        return;
      }

      if (e.key === "Enter") {
        const isDesc = active.classList.contains("desc-text");
        if (isDesc && e.shiftKey && !(e.metaKey || e.ctrlKey)) return;
        e.preventDefault();
        const taskId = active.closest(".task")?.dataset.taskId;
        blurNavigation = "apply";
        applyEditSession();
        active.blur();
        blurNavigation = null;
        if (e.metaKey || e.ctrlKey) {
          if (taskId) selectTask(taskId, { skipTextFocus: true });
        } else {
          finishEditingAfterApply(taskId);
        }
      }
      return;
    }

    if (active === textInput) return;

    // While typing in TTA cells / inputs, disable app shortcuts (C/S/D, arrows, Del, Space…)
    if (isTypingTarget(active)) return;

    // Figma/Penpot-style: hold Space for hand tool, drag to pan HTA
    if (e.code === "Space" || e.key === " ") {
      e.preventDefault();
      if (!e.repeat) setSpacePanArmed(true);
      return;
    }

    if ((e.key === "Enter" && !e.shiftKey) || (e.key === "F2" && !e.ctrlKey && !e.metaKey)) {
      if (handleEnterOnComponent(e.key === "F2" ? { key: "Enter", shiftKey: false, preventDefault: () => e.preventDefault() } : e)) return;
    }

    if (e.key in { ArrowUp: 1, ArrowDown: 1, ArrowLeft: 1, ArrowRight: 1 }) {
      if (active === splitResizer) return;
      if (e.metaKey || e.ctrlKey || e.shiftKey) return; // Ctrl/⌘+arrow is not used (5.4)
      // A selected task moves with the arrow keys, in the directions it can move (Alt/Option+arrow does the same);
      // the browser's Alt+←/→ history is stopped.
      if (e.altKey || ui.selectedTaskId) {
        e.preventDefault();
        if (ui.selectedTaskId) handleSelectedArrow(e.key);
        return;
      }
      e.preventDefault();
      navigateTasks(e.key);
      return;
    }

    if (e.key === "Escape") {
      columnPicker?.classList.remove("open");
      clearSelection();
      return;
    }

    if (e.key === "Delete" || e.key === "Backspace") {
      if (document.activeElement?.isContentEditable) return;
      if (document.activeElement?.tagName === "SELECT") return;
      if (document.activeElement?.tagName === "INPUT") return;
      if (!ui.selectedTaskId) return;
      e.preventDefault();
      deleteSelectedTask();
      return;
    }

    const key = e.key.toLowerCase();
    const btn = document.querySelector(`[data-shortcut="${key}"]`);
    if (btn && !e.metaKey && !e.ctrlKey && !e.altKey) {
      e.preventDefault();
      runAction(btn.dataset.action);
    }
  });

  document.addEventListener("keyup", (e) => {
    if (e.code === "Space" || e.key === " ") {
      setSpacePanArmed(false);
    }
  });

  window.addEventListener("blur", () => {
    setSpacePanArmed(false);
    endPan();
    endSplitResize();
  });

  document.addEventListener("click", (e) => {
    if (
      columnPicker?.classList.contains("open") &&
      !e.target.closest("#columnPicker") &&
      !e.target.closest('[data-action="toggleColumnPicker"]')
    ) {
      columnPicker.classList.remove("open");
    }
  });

  window.addEventListener("resize", () => {
    if (resizeTimeout) clearTimeout(resizeTimeout);
    resizeTimeout = setTimeout(buildConnectors, 100);
  });

  // ---------- Boot ----------

  loadSplitPct();
  state = hydrateFromDom();
  ensureTtaCoversAllTasks(state);
  setTheme(state.meta.theme);
  if (textInput) resetHistory(textInput.value ?? "");
  render(state);
  updateToolbarEnabled();
  resetStateHistory();
  markSaved();

  // Expose for smoke tests / debugging
  window.HTAEditor = {
    getState: () => serializeState(),
    formatNote: FORMAT_NOTE, // the "$comment" written at the top of a saved file
    replaceState,
    getSelectedTaskId: () => ui.selectedTaskId,
    hasUnsavedChanges,
    loadState,
    parseHierarchy,
    treeToIndentedText,
    validateImportState,
    normalizeImportedState,
    formatImportValidationMessage,
    commitFromText,
    countTasks,
    orderedTtaRows,
    addChildTask,
    addSiblingTask,
    duplicateTask,
    deleteSelectedTask,
  };
})();
