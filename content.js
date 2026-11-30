(() => {
  const hiddenAttribute = "data-raketa-codeowners-hidden";
  const treeAttribute = "data-raketa-codeowners-compact-tree";
  const treeSelector = '[data-testid="file-tree-container"], .tree-list-holder';
  const listToggleSelector = '[data-testid="list-view-toggle"]';
  const versionParams = ["diff_id", "start_sha", "commit_id", "diff_head"];
  const classicParams = ["only_context_commits", "expanded"];
  const autoExpandLimit = 10;
  const approvalLabels = {
    approved: "Апрув получен",
    pending: "Ждёт апрува",
    empty: "Нет файлов",
    optional: "Апрув не требуется",
    satisfied: "GitLab закрыл правило без всех апрувов",
    "no-rule": "Нет правила апрува для секции",
    loading: "Загружаем апрувы…",
    unavailable: "Статус апрува недоступен",
  };
  let active;

  function yieldTask() {
    return globalThis.scheduler?.yield?.() ?? new Promise(resolve => setTimeout(resolve, 0));
  }

  async function forEachSlice(items, visit, signal) {
    let deadline = performance.now() + 6;
    for (const item of items) {
      signal.throwIfAborted();
      visit(item);
      if (performance.now() >= deadline) {
        await yieldTask();
        deadline = performance.now() + 6;
      }
    }
    signal.throwIfAborted();
  }

  function element(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function button(className, text) {
    const node = element("button", className, text);
    node.type = "button";
    return node;
  }

  function readData(source) {
    try {
      return JSON.parse(source);
    } catch {
      return null;
    }
  }

  function pathsKey({ oldPath, newPath }) {
    return JSON.stringify([oldPath, newPath]);
  }

  function isTestPath(path) {
    return path.endsWith(".feature")
      || (path.endsWith(".json") && /(?:^|\/)(?:features?|tests?|__tests__|autotest)\//i.test(path));
  }

  function classicWhitespace(url, current) {
    // The Classic Vue app can change its whitespace preference without changing the page URL.
    const entries = performance.getEntriesByType("resource");
    for (let index = entries.length - 1; index >= 0; index--) {
      const { name, initiatorType } = entries[index];
      if (initiatorType !== "xmlhttprequest" || name.split("?")[0] !== url.href) continue;
      const params = new URL(name).searchParams;
      const sameComparison = ["diff_id", "start_sha", "commit_id", ...classicParams]
        .every(key => params.get(key) === current.get(key));
      if (sameComparison && params.has("w")) return params.get("w");
    }
    return current.get("w");
  }

  function metadataUrl(context, root, rapid) {
    const base = reviewData.mergeRequestPath(context);
    const endpoint = rapid ? "diff_files_metadata" : "diffs_metadata.json";
    const url = new URL(`${base}/${endpoint}`, location.origin);
    const current = new URLSearchParams(location.search);

    if (rapid) {
      const nativeEndpoint = readData(root.dataset.appData)?.diff_files_endpoint;
      if (typeof nativeEndpoint === "string") {
        const native = new URL(nativeEndpoint, location.origin);
        if (native.origin === url.origin && native.pathname === url.pathname) url.search = native.search;
      }
    } else {
      const whitespace = classicWhitespace(url, current);
      url.searchParams.set("diff_head", "true");
      url.searchParams.set("view", "inline");
      if (whitespace !== null) url.searchParams.set("w", whitespace);
      for (const key of classicParams) {
        if (current.has(key)) url.searchParams.set(key, current.get(key));
      }
    }
    for (const key of versionParams) {
      if (current.has(key)) url.searchParams.set(key, current.get(key));
    }
    return url;
  }

  function fileUrl(file, rapid) {
    const url = new URL(location.href);
    for (const key of ["file", "file_path", "old_path", "new_path", "line"]) url.searchParams.delete(key);
    if (rapid) {
      if (file.oldPath === file.newPath) {
        url.searchParams.set("file_path", file.newPath);
      } else {
        url.searchParams.set("old_path", file.oldPath);
        url.searchParams.set("new_path", file.newPath);
      }
      url.hash = file.hash ?? "";
    } else if (file.hash) {
      url.searchParams.set("file", file.hash);
      url.hash = `diff-content-${file.hash}`;
    } else {
      url.hash = "";
    }
    return url;
  }

  function mountTree(browser, closedFolders, fileHref, openFile) {
    const host = element("div", "raketa-codeowners-tree");
    host.lang = "ru";
    host.hidden = true;
    const shadow = host.attachShadow({ mode: "open" });
    shadow.adoptedStyleSheets = [ownerFilterStyle];
    const nav = element("nav", "file-tree");
    nav.setAttribute("aria-label", "Файлы по активным фильтрам");
    shadow.append(nav);
    browser.append(host);

    let lastFiles;
    let lastQuery;
    let lastListMode;
    let redrawFrame;
    let drawController;
    let drawing;

    function fileRow(file, showPath) {
      const row = element("li");
      const link = element("a", "tree-file");
      const slash = file.newPath.lastIndexOf("/");
      link.href = fileHref(file);
      link.title = file.oldPath === file.newPath ? file.newPath : `${file.oldPath} → ${file.newPath}`;
      link.append(element("span", "tree-name", file.newPath.slice(slash + 1)));
      if (showPath && slash >= 0) link.append(element("span", "tree-path", file.newPath.slice(0, slash)));
      link.addEventListener("click", event => {
        if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        void openFile(file);
      });
      row.append(link);
      return row;
    }

    function draw(files) {
      const query = browser.querySelector('input[name="diff-tree-search"], [data-testid="diff-tree-search"] input')?.value.trim() ?? "";
      const listMode = browser.querySelector(listToggleSelector)?.getAttribute("aria-current") === "true";
      if (files === lastFiles && query === lastQuery && listMode === lastListMode) return drawing;
      lastFiles = files;
      lastQuery = query;
      lastListMode = listMode;
      drawController?.abort();
      drawController = new AbortController();
      const signal = drawController.signal;
      drawing = build(files, query, listMode, signal)
        .then(() => {
          if (!host.hidden || signal.aborted) return;
          host.hidden = false;
          browser.setAttribute(treeAttribute, "");
        })
        .catch(error => {
          if (!signal.aborted) throw error;
        });
      return drawing;
    }

    async function build(files, query, listMode, signal) {
      const patterns = query.split(",").map(term => term.trim()).filter(Boolean).map(term => {
        const regex = term.split(/(\*+|\?)/).map(part => {
          if (part === "*") return "[^/]*";
          if (part === "?") return "[^/]";
          if (part.startsWith("*")) return ".*";
          return part.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");
        }).join("");
        return new RegExp(regex, "i");
      });
      const results = patterns.length ? [] : files;
      if (patterns.length) {
        await forEachSlice(files, file => {
          if (patterns.some(pattern => pattern.test(file.newPath) || pattern.test(file.oldPath))) results.push(file);
        }, signal);
      }
      if (!results.length) {
        const empty = element("p", "tree-empty", "Файлы не найдены.");
        empty.setAttribute("role", "status");
        nav.replaceChildren(empty);
        return;
      }
      const list = element("ul", "tree-list");
      if (listMode) {
        await forEachSlice(results, file => list.append(fileRow(file, true)), signal);
        signal.throwIfAborted();
        nav.replaceChildren(list);
        return;
      }

      const tree = { folders: new Map(), files: [] };
      await forEachSlice(results, file => {
        const parts = file.newPath.split("/");
        parts.pop();
        let parent = tree;
        for (const name of parts) {
          if (!parent.folders.has(name)) parent.folders.set(name, { folders: new Map(), files: [] });
          parent = parent.folders.get(name);
        }
        parent.files.push(file);
      }, signal);

      function* rows(folder, list, parentPath = "") {
        for (const [name, firstChild] of folder.folders) {
          let child = firstChild;
          let label = name;
          while (!child.files.length && child.folders.size === 1) {
            const [[nextName, nextChild]] = child.folders;
            label += `/${nextName}`;
            child = nextChild;
          }
          const path = parentPath + label;
          const nested = element("ul", "tree-list");
          yield { list, nested, label, path };
          yield* rows(child, nested, `${path}/`);
        }
        for (const file of folder.files) yield { list, file };
      }

      await forEachSlice(rows(tree, list), ({ list, file, nested, label, path }) => {
        if (file) {
          list.append(fileRow(file, false));
          return;
        }
        const row = element("li");
        const details = element("details", "tree-folder");
        const heading = element("summary", "tree-name", label);
        heading.title = path;
        details.open = Boolean(query) || !closedFolders.has(path);
        heading.addEventListener("click", () => {
          if (query) return;
          if (details.open) closedFolders.add(path);
          else closedFolders.delete(path);
        });
        details.append(heading, nested);
        row.append(details);
        list.append(row);
      }, signal);
      signal.throwIfAborted();
      nav.replaceChildren(list);
    }

    function updateSearch() {
      if (redrawFrame !== undefined) return;
      redrawFrame = requestAnimationFrame(() => {
        redrawFrame = undefined;
        if (host.isConnected && lastFiles) void draw(lastFiles).catch(() => {});
      });
    }

    browser.addEventListener("input", updateSearch);
    browser.addEventListener("click", updateSearch);
    return {
      host,
      draw,
      dispose() {
        drawController?.abort();
        cancelAnimationFrame(redrawFrame);
        browser.removeEventListener("input", updateSearch);
        browser.removeEventListener("click", updateSearch);
        browser.removeAttribute(treeAttribute);
        host.remove();
      },
    };
  }

  function mount(context, root, rapid, endpoint) {
    const host = element("div");
    host.id = "raketa-codeowners";
    host.lang = "ru";
    const shadow = host.attachShadow({ mode: "open" });
    shadow.adoptedStyleSheets = [ownerFilterStyle];

    const toolbar = element("section", "toolbar");
    toolbar.setAttribute("aria-label", "Фильтры файлов");
    const picker = button("control picker-toggle", "CODEOWNERS");
    const options = element("div", "options");
    options.id = "raketa-codeowners-options";
    options.popover = "auto";
    picker.setAttribute("popovertarget", options.id);
    options.setAttribute("role", "group");
    options.setAttribute("aria-label", "Фильтры файлов");
    const optionsStatus = element("div", "options-status");
    options.append(optionsStatus);
    const grouping = element("select", "control filter-mode");
    grouping.setAttribute("aria-label", "Группировка CODEOWNERS");
    grouping.append(new Option("По владельцам", "owners"), new Option("По секциям", "sections"));
    const reset = button("option reset", "Все файлы");
    const hideTestsOption = element("label", "option");
    const hideTests = element("input");
    hideTests.type = "checkbox";
    hideTestsOption.append(hideTests, element("span", "", "Скрыть .feature и JSON из тестов"));
    const filterHeading = element("div", "filter-columns filter-heading");
    filterHeading.setAttribute("aria-hidden", "true");
    const headingLabel = element("span");
    filterHeading.append(
      headingLabel,
      element("span", "", "Показать"),
      element("span", "", "Исключить"),
    );
    const ownerHint = element("p", "options-note", "Файл скрывается, если исключены все его владельцы.");

    const jump = element("select", "control jump");
    jump.setAttribute("aria-label", "Перейти к файлу");
    jump.hidden = true;
    const status = element("span", "status");
    status.setAttribute("role", "status");
    const retry = button("control", "Повторить");
    retry.hidden = true;
    toolbar.append(status, retry, jump, picker, options);
    shadow.append(toolbar);

    if (rapid) root.before(host);
    else root.prepend(host);

    const views = {
      owners: { list: element("div"), storageKey: `codeowners-owner:${context.project}` },
      sections: { list: element("div"), storageKey: `codeowners-section:${context.project}` },
    };
    const viewKey = `codeowners-view:${context.project}`;
    // Keep the saved setting from the original .feature filter.
    const hideTestsKey = `codeowners-hide-feature-files:${context.project}`;
    const cardsSelector = rapid ? "diff-file[data-file-data]" : ".diff-file[data-path]";
    const pagerSelector = '[data-testid="file-by-file-navigation"]';
    const nativeSelector = `${cardsSelector}, ${pagerSelector}`;
    const drawer = document.getElementById("js-drawer-container");
    const hiddenNodes = new Set();
    const pendingNodes = new Set();
    const nativeNodes = new Set();
    const trees = new Map();
    const closedFolders = new Set();
    const approvalOptions = new Map();
    const loadingDiffs = new Map();
    let files = [];
    let visibleFiles = [];
    let jumpFiles;
    let sections = [];
    let filesByHash;
    let filesByPaths;
    let filesByNewPath;
    let controller;
    let approvalRequest;
    let filterController;
    let appliedView = "owners";
    let appliedIncluded = new Set();
    let appliedExcluded = new Set();
    let appliedHideTests = false;
    let filesToExpand = new Set();
    let classicFiltered = false;
    let frame;
    let treesDirty = false;
    let observing = false;
    let ready = false;
    let save = Promise.resolve();

    function showStatus(message, busy = false) {
      status.textContent = message;
      optionsStatus.hidden = !busy && ready && views[grouping.value].choices.length > 0;
      optionsStatus.textContent = optionsStatus.hidden ? "" : message;
      for (const indicator of [status, optionsStatus]) indicator.toggleAttribute("data-busy", busy);
      options.setAttribute("aria-busy", String(busy));
      jump.disabled = busy;
    }

    function cardFile(card) {
      const known = filesByHash.get(card.id);
      if (known) return known;
      if (!rapid) return filesByNewPath.get(card.dataset.path);
      const data = readData(card.dataset.fileData);
      if (!data || typeof data.old_path !== "string" || typeof data.new_path !== "string") return null;
      const paths = { oldPath: data.old_path, newPath: data.new_path };
      return filesByPaths.get(pathsKey(paths)) ?? {
        ...paths,
        ...reviewData.fileOwnership(paths.oldPath, paths.newPath, sections),
      };
    }

    function hasActiveFilter() {
      return appliedIncluded.size > 0 || appliedExcluded.size > 0 || appliedHideTests;
    }

    function matches(file) {
      if (appliedHideTests && (isTestPath(file.oldPath) || isTestPath(file.newPath))) return false;
      const keys = file[appliedView];
      if (appliedView === "owners") {
        if (keys.length && keys.every(key => appliedExcluded.has(key))) return false;
      } else if (keys.some(key => appliedExcluded.has(key))) {
        return false;
      }
      return !appliedIncluded.size || keys.some(key => appliedIncluded.has(key));
    }

    function setHidden(node, hidden) {
      node.toggleAttribute(hiddenAttribute, hidden);
      if (hidden) hiddenNodes.add(node);
      else hiddenNodes.delete(node);
    }

    function expandFile(card, file) {
      if (!filesToExpand.has(file) || !root.contains(card)) return;
      if (rapid) {
        const details = card.querySelector("details[data-file-body]");
        if (!details || !card.querySelector("diff-file-mounted:defined")) return;
        filesToExpand.delete(file);
        // The native details toggle updates GitLab's collapsed state without moving focus.
        if (!details.open) details.open = true;
        const load = details.querySelector('button[data-click="showChanges"]:enabled');
        if (load) {
          loadingDiffs.set(file, load);
          load.click();
        }
      } else {
        filesToExpand.delete(file);
        card.querySelector(`
          [data-testid="diff-file-warning"] button[data-testid="expand-button"]:enabled,
          .js-file-title .file-header-content > button:enabled:has(.gl-animated-icon-off)
        `)?.click();
      }
    }

    function applyNodeVisibility(node) {
      if (node.matches(cardsSelector)) {
        const file = cardFile(node);
        const outsideSelection = Boolean(file && !matches(file));
        setHidden(node, !classicFiltered && outsideSelection);
        if (file && !outsideSelection) expandFile(node, file);
        return;
      }
      // GitLab's one-file pager uses the complete list. The chooser uses the filtered list.
      setHidden(node, true);
    }

    function syncTrees() {
      const browsers = new Set(root.querySelectorAll(treeSelector));
      for (const browser of drawer?.querySelectorAll(treeSelector) ?? []) {
        if (browser.closest(".diffs-tree-drawer")) browsers.add(browser);
      }
      for (const [browser, tree] of trees) {
        if (browsers.has(browser) && tree.host.isConnected) continue;
        tree.dispose();
        trees.delete(browser);
      }
      const updates = [];
      for (const browser of browsers) {
        if (!trees.has(browser)) {
          trees.set(browser, mountTree(browser, closedFolders, file => fileUrl(file, rapid), file => openFile(file, browser)));
        }
        updates.push(trees.get(browser).draw(visibleFiles));
      }
      return Promise.all(updates);
    }

    function trackNode(node) {
      nativeNodes.add(node);
      pendingNodes.add(node);
    }

    function releaseNode(node) {
      nativeNodes.delete(node);
      pendingNodes.delete(node);
      if (hiddenNodes.has(node)) setHidden(node, false);
    }

    function scheduleVisibility(records) {
      for (const record of records) {
        if (record.type === "attributes") {
          if (record.target.matches(nativeSelector)) trackNode(record.target);
          if (record.target.matches(listToggleSelector)) treesDirty = true;
          continue;
        }
        // Updates inside a file, such as comment forms and expanded lines, cannot change its owner.
        if (record.target instanceof Element && record.target.closest(cardsSelector)) continue;
        for (const node of record.removedNodes) {
          if (!(node instanceof Element)) continue;
          releaseNode(node);
          if (node.matches(cardsSelector)) continue;
          if (node.matches(`${treeSelector}, .raketa-codeowners-tree`) || node.querySelector(treeSelector)) treesDirty = true;
          for (const child of node.querySelectorAll(nativeSelector)) releaseNode(child);
        }
        for (const node of record.addedNodes) {
          if (!(node instanceof Element)) continue;
          if (node.matches(nativeSelector)) trackNode(node);
          if (node.matches(cardsSelector)) continue;
          if (node.matches(treeSelector) || node.querySelector(treeSelector)) treesDirty = true;
          for (const child of node.querySelectorAll(nativeSelector)) trackNode(child);
        }
      }
      if ((!pendingNodes.size && !treesDirty) || frame !== undefined) return;
      frame = requestAnimationFrame(() => {
        frame = undefined;
        for (const node of pendingNodes) {
          if (root.contains(node) || drawer?.contains(node)) applyNodeVisibility(node);
        }
        pendingNodes.clear();
        if (treesDirty) {
          treesDirty = false;
          if (hasActiveFilter()) void syncTrees().catch(() => {});
        }
      });
    }

    const observer = new MutationObserver(scheduleVisibility);
    const observedChanges = {
      childList: true, subtree: true, attributes: true,
      attributeFilter: rapid ? ["data-file-data", "aria-current"] : ["data-path", "id", "aria-current"],
    };
    function onDiffFileMounted(event) {
      const card = event.target;
      if ((!filesToExpand.size && !loadingDiffs.size) || !card.matches(cardsSelector)) return;
      const file = cardFile(card);
      const load = loadingDiffs.get(file);
      if (load && !load.isConnected) {
        loadingDiffs.delete(file);
        // GitLab focuses the replacement card synchronously after mounting it.
        if (load.disabled && !card.inert) {
          card.inert = true;
          queueMicrotask(() => { card.inert = false; });
        }
      }
      if (!filesToExpand.has(file)) return;
      trackNode(card);
      scheduleVisibility([]);
    }

    function clearVisibility() {
      observer.disconnect();
      observing = false;
      cancelAnimationFrame(frame);
      frame = undefined;
      treesDirty = false;
      pendingNodes.clear();
      nativeNodes.clear();
      for (const node of hiddenNodes) node.removeAttribute(hiddenAttribute);
      hiddenNodes.clear();
      for (const tree of trees.values()) tree.dispose();
      trees.clear();
    }

    function applyVisibility() {
      if (!hasActiveFilter()) {
        clearVisibility();
        return;
      }
      if (!observing) {
        observing = true;
        for (const scope of [root, drawer]) {
          if (!scope) continue;
          for (const node of scope.querySelectorAll(nativeSelector)) nativeNodes.add(node);
          observer.observe(scope, observedChanges);
        }
      }
      for (const node of nativeNodes) applyNodeVisibility(node);
    }

    function resetClassicFilter() {
      if (!classicFiltered) return;
      root.dispatchEvent(new Event("raketa-codeowners-reset-classic"));
      classicFiltered = false;
    }

    function updatePicker(choices) {
      const shown = choices.filter(({ key }) => appliedIncluded.has(key)).map(({ label }) => label);
      const hidden = choices.filter(({ key }) => appliedExcluded.has(key)).map(({ label }) => label);
      const activeCount = shown.length + hidden.length + Number(appliedHideTests);
      const caption = activeCount === 1 && shown.length ? shown[0] : activeCount;
      picker.textContent = activeCount ? `CODEOWNERS · ${caption}` : "CODEOWNERS";
      const summary = [];
      if (shown.length) summary.push(`Показать — ${shown.join(", ")}`);
      if (hidden.length) summary.push(`Исключить — ${hidden.join(", ")}`);
      if (appliedHideTests) summary.push(hideTestsOption.textContent);
      picker.title = summary.join("\n");
      reset.setAttribute("aria-pressed", String(!hasActiveFilter()));
    }

    async function renderJump(signal) {
      if (!hasActiveFilter() || !visibleFiles.length) {
        jump.hidden = true;
        return;
      }
      if (jumpFiles === visibleFiles) {
        jump.hidden = false;
        return;
      }
      const destinationsFiles = visibleFiles;
      const destinations = document.createDocumentFragment();
      destinations.append(new Option("Перейти к файлу…", ""));
      const groups = new Map();
      await forEachSlice(destinationsFiles.entries(), ([index, file]) => {
        const slash = file.newPath.lastIndexOf("/");
        const folder = slash < 0 ? "/" : file.newPath.slice(0, slash);
        if (!groups.has(folder)) {
          const group = element("optgroup");
          group.label = folder;
          destinations.append(group);
          groups.set(folder, group);
        }
        const name = file.newPath.slice(slash + 1);
        groups.get(folder).append(new Option(name, String(index)));
      }, signal);
      signal.throwIfAborted();
      jump.replaceChildren(destinations);
      jumpFiles = destinationsFiles;
      jump.hidden = false;
    }

    async function renderSelection(signal) {
      signal.throwIfAborted();
      appliedView = grouping.value;
      const { choices, included, excluded } = views[appliedView];
      const availableKeys = choices.map(({ key }) => key);
      appliedIncluded = new Set(availableKeys.filter(key => included.has(key)));
      appliedExcluded = new Set(availableKeys.filter(key => excluded.has(key)));
      appliedHideTests = hideTests.checked;
      updatePicker(choices);
      const filtering = hasActiveFilter();
      const nextFiles = filtering ? files.filter(matches) : files;
      if (visibleFiles.length !== nextFiles.length || nextFiles.some((file, index) => file !== visibleFiles[index])) {
        visibleFiles = nextFiles;
      }
      if (filtering) {
        filesToExpand = new Set(visibleFiles.slice(0, autoExpandLimit));
        if (!rapid) {
          const detail = visibleFiles.map(({ hash, newPath }) => ({ hash, newPath }));
          classicFiltered = !root.dispatchEvent(new CustomEvent("raketa-codeowners-filter-classic", {
            bubbles: true, cancelable: true, detail,
          }));
        }
      } else {
        resetClassicFilter();
      }
      applyVisibility();
      await Promise.all([renderJump(signal), filtering ? syncTrees() : undefined]);
      signal.throwIfAborted();

      let message = sections.length ? "" : "В целевой ветке нет правил CODEOWNERS.";
      if (sections.length && !choices.length) message = "В CODEOWNERS не указаны владельцы.";
      if (filtering) {
        message = visibleFiles.length
          ? `Файлы · ${visibleFiles.length} из ${files.length}`
          : "Нет файлов, подходящих под фильтры.";
      }
      showStatus(message);
    }

    function requestFilter() {
      filterController?.abort();
      filesToExpand.clear();
      filterController = new AbortController();
      const signal = filterController.signal;
      jump.disabled = true;
      void renderSelection(signal).catch(error => {
        if (!signal.aborted) showStatus(error instanceof Error ? error.message : "Не удалось применить фильтр.");
      });
    }

    function savePreferences(preferences) {
      save = save.then(() => chrome.storage.local.set(preferences)).catch(() => {});
      requestFilter();
    }

    function labelOption({ option, show, exclude, caption }, state) {
      const label = approvalLabels[state];
      if (label) {
        option.dataset.approval = state;
        option.title = label;
      }
      const description = label ? `${caption} · ${label}` : caption;
      show.setAttribute("aria-label", `Показать ${description}`);
      exclude.setAttribute("aria-label", `Исключить ${description}`);
    }

    async function refreshApprovals() {
      if (!ready || grouping.value !== "sections" || !approvalOptions.size) return;
      const { signal } = controller;
      if (approvalRequest === signal) return;
      approvalRequest = signal;
      for (const entry of approvalOptions.values()) labelOption(entry, "loading");
      const approvals = await reviewData.loadApprovals(context, signal).catch(() => null);
      if (approvalRequest === signal) approvalRequest = undefined;
      if (signal.aborted) return;
      for (const [key, entry] of approvalOptions) {
        labelOption(entry, approvals ? approvals.get(key) ?? "no-rule" : "unavailable");
      }
    }

    async function renderView(mode, preference, signal) {
      const view = views[mode];
      const bySection = mode === "sections";
      let savedIncluded = Array.isArray(preference) ? preference : preference?.included;
      if (typeof preference === "string" && preference.startsWith("section:")) {
        savedIncluded = [preference.slice("section:".length)];
      }
      const included = new Set(Array.isArray(savedIncluded) ? savedIncluded : []);
      const excluded = new Set(Array.isArray(preference?.excluded) ? preference.excluded : []);
      for (const key of excluded) included.delete(key);
      view.included = included;
      view.excluded = excluded;
      view.choices = bySection ? sections : reviewData.listOwners(sections);
      const counts = new Map();
      for (const file of files) {
        for (const key of file[mode]) counts.set(key, (counts.get(key) ?? 0) + 1);
      }
      const rowsWithFiles = document.createDocumentFragment();
      const rowsWithoutFiles = document.createDocumentFragment();
      await forEachSlice(view.choices, ({ label, key }) => {
        const option = element("div", "filter-columns");
        const count = counts.get(key) ?? 0;
        const caption = `${label} · ${count}`;
        const name = element("span", "filter-name");
        if (bySection) {
          const marker = element("span", "approval-marker");
          marker.setAttribute("aria-hidden", "true");
          name.append(marker);
        }
        name.append(element("span", "", caption));
        option.append(name);
        const [show, exclude] = [included, excluded].map(selection => {
          const choice = element("label", "filter-choice");
          const input = element("input");
          input.type = "checkbox";
          input.checked = selection.has(key);
          choice.append(input);
          option.append(choice);
          return input;
        });
        option.addEventListener("change", ({ target }) => {
          const [selection, otherSelection, otherInput] = target === show
            ? [included, excluded, exclude]
            : [excluded, included, show];
          if (target.checked) {
            selection.add(key);
            otherSelection.delete(key);
            otherInput.checked = false;
          } else {
            selection.delete(key);
          }
          savePreferences({ [view.storageKey]: { included: [...included], excluded: [...excluded] } });
        });
        const entry = { option, show, exclude, caption };
        if (bySection) {
          labelOption(entry, count ? "loading" : "empty");
          if (count) approvalOptions.set(key, entry);
        } else {
          labelOption(entry);
        }
        const rows = count ? rowsWithFiles : rowsWithoutFiles;
        rows.append(option);
      }, signal);
      signal.throwIfAborted();
      view.list.replaceChildren(rowsWithFiles, rowsWithoutFiles);
    }

    function updateView() {
      const mode = grouping.value;
      views.owners.list.hidden = mode !== "owners";
      views.sections.list.hidden = mode !== "sections";
      headingLabel.textContent = mode === "owners" ? "Владелец" : "Секция";
      filterHeading.hidden = !views[mode].choices.length;
      ownerHint.hidden = mode !== "owners" || filterHeading.hidden;
      options.scrollTop = 0;
      if (options.matches(":popover-open")) void refreshApprovals();
    }

    async function load() {
      controller?.abort();
      const current = new AbortController();
      controller = current;
      ready = false;
      retry.hidden = true;
      showStatus("Загружаем CODEOWNERS…", true);
      try {
        const keys = [views.owners.storageKey, views.sections.storageKey, hideTestsKey, viewKey];
        const [rules, entries, stored] = await Promise.all([
          reviewData.loadSections(context, current.signal),
          reviewData.loadFiles(endpoint, current.signal),
          chrome.storage.local.get(keys).catch(() => ({})),
        ]);
        if (current.signal.aborted) return;
        sections = rules;
        files = [];
        await forEachSlice(entries, file => {
          files.push({ ...file, ...reviewData.fileOwnership(file.oldPath, file.newPath, sections) });
        }, current.signal);
        filesByHash = new Map(files.filter(file => file.hash).map(file => [file.hash, file]));
        if (rapid) filesByPaths = new Map(files.map(file => [pathsKey(file), file]));
        else filesByNewPath = new Map(files.map(file => [file.newPath, file]));
        hideTests.checked = stored[hideTestsKey] === true;
        grouping.value = stored[viewKey] === "sections" ? "sections" : "owners";
        approvalOptions.clear();
        await renderView("owners", stored[views.owners.storageKey], current.signal);
        await renderView("sections", stored[views.sections.storageKey], current.signal);
        current.signal.throwIfAborted();
        reset.textContent = `Все файлы · ${files.length}`;
        ready = true;
        options.replaceChildren(
          optionsStatus, grouping, reset, hideTestsOption, ownerHint, filterHeading, views.owners.list, views.sections.list,
        );
        updateView();
        requestFilter();
      } catch (error) {
        if (current.signal.aborted) return;
        showStatus(error instanceof Error ? error.message : "Не удалось загрузить CODEOWNERS.");
        retry.hidden = false;
      }
    }

    grouping.addEventListener("change", () => {
      updateView();
      savePreferences({ [viewKey]: grouping.value });
    });
    hideTests.addEventListener("change", () => savePreferences({ [hideTestsKey]: hideTests.checked }));
    options.addEventListener("toggle", event => {
      if (event.newState === "open") void refreshApprovals();
    });
    options.addEventListener("focusout", event => {
      const next = event.relatedTarget;
      if (next && next !== picker && !options.contains(next) && options.matches(":popover-open")) options.hidePopover();
    });
    reset.addEventListener("click", () => {
      const { included, excluded, list, storageKey } = views[grouping.value];
      if (!included.size && !excluded.size && !hideTests.checked) return;
      included.clear();
      excluded.clear();
      hideTests.checked = false;
      for (const input of list.querySelectorAll("input:checked")) input.checked = false;
      savePreferences({ [storageKey]: { included: [], excluded: [] }, [hideTestsKey]: false });
    });
    async function openFile(file, browser = root) {
      const card = (file.hash && document.getElementById(file.hash))
        || (!rapid && root.querySelector(`${cardsSelector}[data-path="${CSS.escape(file.newPath)}"]`));
      const row = `[data-file-row="${CSS.escape(file.hash ?? "")}"]`;
      const control = `:is(a, button)${row}`;
      const link = file.hash && browser.querySelector(rapid ? control : `${control}, ${row} :is(a, button).file-row`);
      const pager = root.querySelector(pagerSelector);
      if (link && !link.matches(":disabled, [aria-disabled='true']") && (!rapid || card || pager)) {
        link.click();
        return;
      }
      if (browser.closest(".diffs-tree-drawer")) document.querySelector('[data-testid="file-tree-drawer-button"]')?.click();
      if (card && root.contains(card)) {
        card.scrollIntoView({ block: "start" });
        return;
      }
      if (!rapid && file.hash && pager && location.hash !== `#${file.hash}`) {
        // Classic listens for bare hash changes in its file-by-file view.
        location.hash = file.hash;
        return;
      }
      const url = fileUrl(file, rapid);
      await save;
      if (root.isConnected && !controller.signal.aborted) location.assign(url);
    }

    jump.addEventListener("change", () => {
      const file = jump.value && jumpFiles?.[Number(jump.value)];
      jump.value = "";
      if (file) void openFile(file);
    });
    retry.addEventListener("click", () => void load());
    if (rapid) root.addEventListener("DiffFileMounted", onDiffFileMounted);
    void load();

    return {
      root,
      endpoint: endpoint.href,
      isConnected: () => root.isConnected && host.isConnected,
      dispose() {
        controller.abort();
        filterController?.abort();
        resetClassicFilter();
        root.removeEventListener("DiffFileMounted", onDiffFileMounted);
        clearVisibility();
        host.remove();
      },
    };
  }

  const pageObserver = new MutationObserver(() => {
    if (!active?.isConnected()) update();
  });

  function update() {
    const context = reviewData.mergeRequestFromPath(location.pathname);
    const classicTabLink = context && new URLSearchParams(location.search).get("tab") === "diffs"
      && location.pathname.replace(/\/$/, "") === reviewData.mergeRequestPath(context);
    if (!context || (!/\/diffs\/?$/.test(location.pathname) && !classicTabLink)) {
      pageObserver.disconnect();
      active?.dispose();
      active = undefined;
      return;
    }
    pageObserver.observe(document.body, { childList: true, subtree: true });
    const rapid = document.querySelector(".merge-request [data-rapid-diffs]");
    const root = rapid ?? document.querySelector(".merge-request :is(#diffs, #js-diffs-app:has(.diff-files-holder))");
    const endpoint = root && metadataUrl(context, root, Boolean(rapid));
    if (active?.root === root && active.endpoint === endpoint?.href && active.isConnected()) return;
    active?.dispose();
    active = root ? mount(context, root, Boolean(rapid), endpoint) : undefined;
  }

  update();
  if (window.navigation) window.navigation.addEventListener("currententrychange", update);
  else window.addEventListener("popstate", update);
})();
