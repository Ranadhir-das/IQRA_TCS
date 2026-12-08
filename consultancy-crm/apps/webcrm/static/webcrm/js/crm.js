/* ==========================================================================
   IQRA TCS Admin Web CRM — Interactive Shell, Progressive HTMX & UI Helpers
   ========================================================================== */
(function () {
  "use strict";

  var SIDEBAR_STORAGE_KEY = "iqra_crm_sidebar_collapsed";

  /* 1. Restore desktop collapsed sidebar preference */
  try {
    if (window.localStorage.getItem(SIDEBAR_STORAGE_KEY) === "1") {
      document.body.classList.add("sidebar-collapsed");
    }
  } catch (_e) {
    /* ignore storage errors */
  }

  /* 2. Live Asia/Kolkata (IST) clock in header */
  function updateIstClock() {
    var clockEl = document.getElementById("crm-ist-clock");
    if (!clockEl) return;
    try {
      var formatted = new Intl.DateTimeFormat("en-GB", {
        timeZone: "Asia/Kolkata",
        day: "2-digit",
        month: "short",
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
      }).format(new Date());
      clockEl.textContent = formatted + " IST";
    } catch (_e) {
      /* keep server-rendered fallback */
    }
  }
  updateIstClock();
  window.setInterval(updateIstClock, 30000);

  /* 3. Bulk Lead Selection Counter Helper */
  function syncLeadSelectionCount() {
    var checkboxes = document.querySelectorAll(".lead-row-checkbox:not(:disabled)");
    var checkedCount = 0;
    checkboxes.forEach(function (cb) {
      var row = cb.closest("tr");
      if (cb.checked) {
        checkedCount += 1;
        if (row) row.classList.add("is-selected");
      } else if (row) {
        row.classList.remove("is-selected");
      }
    });
    var badge = document.getElementById("bulk-selected-count");
    if (badge) {
      badge.textContent = checkedCount + " selected";
    }
    var selectAll = document.getElementById("select-all-leads");
    if (selectAll && checkboxes.length > 0) {
      selectAll.checked = checkedCount === checkboxes.length;
      selectAll.indeterminate = checkedCount > 0 && checkedCount < checkboxes.length;
    }
  }

  /* 4. Accessible Confirmation Modal & Mobile Sidebar Helpers */
  var pendingConfirmAction = null;

  function setMobileSidebarOpen(isOpen) {
    if (isOpen) {
      document.body.classList.add("sidebar-open");
    } else {
      document.body.classList.remove("sidebar-open");
    }
    var toggles = document.querySelectorAll("[data-action='toggle-mobile-sidebar']");
    toggles.forEach(function (btn) {
      btn.setAttribute("aria-expanded", isOpen ? "true" : "false");
    });
  }

  function openConfirmModal(message, triggerEl) {
    var modal = document.getElementById("crm-confirm-modal");
    var msgEl = document.getElementById("crm-confirm-modal-message");
    if (!modal || !msgEl) {
      return window.confirm(message);
    }
    msgEl.textContent = message;
    pendingConfirmAction = triggerEl;
    modal.classList.add("is-open");
    modal.setAttribute("aria-hidden", "false");
    var confirmBtn = document.getElementById("crm-confirm-modal-accept");
    if (confirmBtn) confirmBtn.focus();
    return false;
  }

  function closeConfirmModal(restoreFocus) {
    var modal = document.getElementById("crm-confirm-modal");
    var triggerToFocus = pendingConfirmAction;
    if (modal) {
      modal.classList.remove("is-open");
      modal.setAttribute("aria-hidden", "true");
    }
    pendingConfirmAction = null;
    if (restoreFocus !== false && triggerToFocus && typeof triggerToFocus.focus === "function") {
      triggerToFocus.focus();
    }
  }

  /* 5. Delegated Click & Change Handlers */
  document.addEventListener("click", function (event) {
    /* Mobile sidebar open/close */
    var mobileToggle = event.target.closest("[data-action='toggle-mobile-sidebar']");
    if (mobileToggle) {
      event.preventDefault();
      var nextOpen = !document.body.classList.contains("sidebar-open");
      setMobileSidebarOpen(nextOpen);
      return;
    }

    var backdrop = event.target.closest("#crm-sidebar-backdrop");
    if (backdrop) {
      setMobileSidebarOpen(false);
      return;
    }

    /* Desktop sidebar collapse toggle */
    var desktopToggle = event.target.closest("[data-action='toggle-desktop-sidebar']");
    if (desktopToggle) {
      event.preventDefault();
      var collapsed = document.body.classList.toggle("sidebar-collapsed");
      try {
        window.localStorage.setItem(SIDEBAR_STORAGE_KEY, collapsed ? "1" : "0");
      } catch (_e) {
        /* ignore */
      }
      return;
    }

    /* Password visibility toggle */
    var pwToggle = event.target.closest("[data-toggle-password]");
    if (pwToggle) {
      event.preventDefault();
      var targetId = pwToggle.getAttribute("data-toggle-password");
      var input = targetId ? document.getElementById(targetId) : null;
      if (input) {
        var nextType = input.getAttribute("type") === "password" ? "text" : "password";
        input.setAttribute("type", nextType);
        pwToggle.setAttribute(
          "aria-label",
          nextType === "password" ? "Show password" : "Hide password"
        );
        pwToggle.setAttribute(
          "title",
          nextType === "password" ? "Show password" : "Hide password"
        );
      }
      return;
    }

    /* Modal backdrop click dismissal */
    if (event.target && event.target.id === "crm-confirm-modal") {
      event.preventDefault();
      closeConfirmModal(true);
      return;
    }

    /* Modal cancel / accept buttons */
    if (event.target.closest("[data-action='cancel-confirm-modal']")) {
      event.preventDefault();
      closeConfirmModal(true);
      return;
    }

    if (event.target.closest("#crm-confirm-modal-accept")) {
      event.preventDefault();
      var targetEl = pendingConfirmAction;
      closeConfirmModal(false);
      if (targetEl) {
        targetEl.setAttribute("data-confirmed", "true");
        if (targetEl.tagName === "FORM") {
          targetEl.submit();
        } else {
          targetEl.click();
        }
      }
      return;
    }

    /* Confirmation dialog on [data-confirm] elements */
    var confirmBtn = event.target.closest("[data-confirm]");
    if (confirmBtn) {
      if (confirmBtn.getAttribute("data-confirmed") === "true") {
        confirmBtn.removeAttribute("data-confirmed");
        return;
      }
      var message = confirmBtn.getAttribute("data-confirm");
      if (message) {
        var modal = document.getElementById("crm-confirm-modal");
        if (modal) {
          event.preventDefault();
          openConfirmModal(message, confirmBtn);
        } else if (!window.confirm(message)) {
          event.preventDefault();
        }
        return;
      }
    }

    /* Quick date range preset pill on Dashboard */
    var presetBtn = event.target.closest("[data-date-preset]");
    if (presetBtn) {
      event.preventDefault();
      var fromInput = document.getElementById("filter-date-from");
      var toInput = document.getElementById("filter-date-to");
      var filterForm = document.getElementById("dashboard-filter-form");
      if (fromInput && toInput) {
        fromInput.value = presetBtn.getAttribute("data-date-from") || "";
        toInput.value = presetBtn.getAttribute("data-date-to") || "";
      }
      document.querySelectorAll("[data-date-preset]").forEach(function (el) {
        el.classList.toggle("is-active", el === presetBtn);
      });
      if (filterForm) {
        if (typeof filterForm.requestSubmit === "function") {
          filterForm.requestSubmit();
        } else {
          filterForm.submit();
        }
      }
      return;
    }

    /* Interactive chart view-filter tabs on Dashboard */
    var chartTab = event.target.closest("[data-chart-filter]");
    if (chartTab) {
      event.preventDefault();
      var selectedGroup = chartTab.getAttribute("data-chart-filter") || "all";
      document.querySelectorAll("[data-chart-filter]").forEach(function (tab) {
        var active = tab === chartTab;
        tab.classList.toggle("is-active", active);
        tab.setAttribute("aria-selected", active ? "true" : "false");
      });
      document.querySelectorAll("[data-chart-panel]").forEach(function (panel) {
        var panelGroup = panel.getAttribute("data-chart-panel");
        var show = selectedGroup === "all" || panelGroup === selectedGroup;
        panel.style.display = show ? "" : "none";
      });
      return;
    }
  });

  /* 5b. Interactive Chart Hover Tooltip */
  document.addEventListener("mousemove", function (event) {
    var tooltipEl = document.getElementById("crm-chart-tooltip");
    if (!tooltipEl) return;
    var trigger = event.target.closest ? event.target.closest("[data-chart-tooltip]") : null;
    if (!trigger) {
      tooltipEl.classList.remove("is-visible");
      tooltipEl.setAttribute("aria-hidden", "true");
      return;
    }
    var text = trigger.getAttribute("data-chart-tooltip");
    if (!text) return;
    tooltipEl.textContent = text;
    tooltipEl.classList.add("is-visible");
    tooltipEl.setAttribute("aria-hidden", "false");
    var x = Math.min(window.innerWidth - 220, event.clientX + 14);
    var y = Math.max(12, event.clientY - 36);
    tooltipEl.style.left = x + "px";
    tooltipEl.style.top = y + "px";
  });

  document.addEventListener("change", function (event) {
    if (event.target && event.target.id === "select-all-leads") {
      var checked = event.target.checked;
      var checkboxes = document.querySelectorAll(".lead-row-checkbox");
      checkboxes.forEach(function (cb) {
        if (!cb.disabled) {
          cb.checked = checked;
        }
      });
      syncLeadSelectionCount();
      return;
    }

    if (event.target && event.target.classList.contains("lead-row-checkbox")) {
      syncLeadSelectionCount();
    }
  });

  document.addEventListener("keydown", function (event) {
    var modal = document.getElementById("crm-confirm-modal");
    var isModalOpen = modal && modal.classList.contains("is-open");

    if (event.key === "Escape") {
      if (isModalOpen) {
        event.preventDefault();
        closeConfirmModal(true);
      }
      if (document.body.classList.contains("sidebar-open")) {
        setMobileSidebarOpen(false);
      }
      return;
    }

    if (event.key === "Tab" && isModalOpen) {
      var focusables = Array.prototype.slice.call(
        modal.querySelectorAll(
          "button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex='-1'])"
        )
      );
      if (focusables.length > 0) {
        var first = focusables[0];
        var last = focusables[focusables.length - 1];
        if (event.shiftKey) {
          if (document.activeElement === first || !modal.contains(document.activeElement)) {
            event.preventDefault();
            last.focus();
          }
        } else {
          if (document.activeElement === last || !modal.contains(document.activeElement)) {
            event.preventDefault();
            first.focus();
          }
        }
      }
    }
  });

  /* 6. Progressive HTMX-compatible [hx-get] form & link handler */
  function syncDashboardExportLinks() {
    var fromInput = document.getElementById("filter-date-from");
    var toInput = document.getElementById("filter-date-to");
    var empSelect = document.getElementById("filter-employee");
    if (!fromInput || !toInput) return;
    var df = fromInput.value || "";
    var dt = toInput.value || "";
    var emp = empSelect ? empSelect.value || "" : "";
    document.querySelectorAll("[data-export-base]").forEach(function (link) {
      var base = link.getAttribute("data-export-base");
      var rtype = link.getAttribute("data-report-type");
      var fmt = link.getAttribute("data-export-format");
      if (!base || !rtype || !fmt) return;
      var q = new URLSearchParams();
      q.set("report_type", rtype);
      q.set("export_format", fmt);
      if (df) q.set("date_from", df);
      if (dt) q.set("date_to", dt);
      if (emp) {
        if (rtype === "leads") {
          q.set("assigned_to", emp);
        } else {
          q.set("employee_id", emp);
        }
      }
      link.setAttribute("href", base + "?" + q.toString());
    });
  }

  document.addEventListener("submit", function (event) {
    var form = event.target;
    if (!form || !form.hasAttribute("hx-get")) return;
    syncDashboardExportLinks();
    var hxUrl = form.getAttribute("hx-get");
    var hxTargetSelector = form.getAttribute("hx-target");
    if (!hxUrl || !hxTargetSelector) return;

    var targetEl = document.querySelector(hxTargetSelector);
    if (!targetEl || typeof window.fetch !== "function") return;

    event.preventDefault();
    var targetId = hxTargetSelector.replace(/^#/, "");
    var formData = new FormData(form);
    var params = new URLSearchParams();
    formData.forEach(function (value, key) {
      if (typeof value === "string") {
        params.append(key, value);
      }
    });
    var queryStr = params.toString();
    var requestUrl = hxUrl + (queryStr ? (hxUrl.indexOf("?") >= 0 ? "&" : "?") + queryStr : "");

    var indicator = document.getElementById("hx-loading-indicator");
    if (indicator) indicator.classList.add("is-loading");

    window
      .fetch(requestUrl, {
        method: "GET",
        headers: {
          "HX-Request": "true",
          "HX-Target": targetId,
          "X-Requested-With": "XMLHttpRequest",
        },
        credentials: "same-origin",
      })
      .then(function (response) {
        if (!response.ok) {
          throw new Error("HTTP " + response.status);
        }
        return response.text();
      })
      .then(function (html) {
        targetEl.innerHTML = html;
        if (form.getAttribute("hx-push-url") === "true" && window.history.pushState) {
          window.history.pushState({}, "", requestUrl);
        }
        syncLeadSelectionCount();
      })
      .catch(function () {
        window.location.href = requestUrl;
      })
      .finally(function () {
        if (indicator) indicator.classList.remove("is-loading");
      });
  });

  /* 7. Pause sibling CRM call recording audio players when one starts */
  document.addEventListener(
    "play",
    function (event) {
      var target = event.target;
      if (!target || !target.classList || !target.classList.contains("crm-call-audio-player")) {
        return;
      }
      document.querySelectorAll(".crm-call-audio-player").forEach(function (other) {
        if (other !== target && !other.paused) {
          other.pause();
        }
      });
    },
    true
  );

  /* 8. Multi-Caller Batch Upload & Distribution Picker (CSP-safe) */
  function syncCallerPicker(picker) {
    if (!picker) return;
    var inputs = Array.prototype.slice.call(
      picker.querySelectorAll(".crm-caller-pick-input")
    );
    var selected = [];
    inputs.forEach(function (cb) {
      var card = cb.closest(".crm-caller-pick-card");
      if (cb.checked) {
        selected.push(cb);
        if (card) card.classList.add("is-selected");
      } else if (card) {
        card.classList.remove("is-selected");
      }
    });

    var countBadge = picker.querySelector("[data-caller-selected-count]");
    if (countBadge) {
      countBadge.textContent = selected.length + " selected";
    }

    var totalAttr = picker.getAttribute("data-total-leads");
    var hasTotal = totalAttr !== null && totalAttr !== "";
    var totalLeads = hasTotal ? Math.max(0, parseInt(totalAttr, 10) || 0) : null;

    var summaryEl = picker.querySelector("[data-caller-picker-summary]");
    if (summaryEl) {
      if (selected.length === 0) {
        summaryEl.textContent = hasTotal
          ? "No callers selected — " + totalLeads + " lead(s) will remain unassigned."
          : "Leave unchecked to import as Unassigned, pick 1 caller for all leads, or pick multiple callers to split evenly.";
      } else if (selected.length === 1) {
        var oneName = selected[0].getAttribute("data-caller-name") || "selected caller";
        summaryEl.textContent = hasTotal
          ? "All " + totalLeads + " lead(s) will be assigned to " + oneName + "."
          : "1 caller selected (" + oneName + ") — all imported leads will be assigned to them.";
      } else {
        if (hasTotal) {
          var baseEach = Math.floor(totalLeads / selected.length);
          var rem = totalLeads % selected.length;
          var rangeText = rem > 0 ? baseEach + "–" + (baseEach + 1) : String(baseEach);
          summaryEl.textContent =
            totalLeads +
            " lead(s) will be split evenly across " +
            selected.length +
            " callers (" +
            rangeText +
            " each).";
        } else {
          summaryEl.textContent =
            selected.length +
            " callers selected — imported leads will be split evenly across them (round-robin).";
        }
      }
    }

    var chipsEl = picker.querySelector("[data-caller-split-chips]");
    if (chipsEl && hasTotal) {
      while (chipsEl.firstChild) {
        chipsEl.removeChild(chipsEl.firstChild);
      }
      if (selected.length === 0) {
        var emptyBadge = document.createElement("span");
        emptyBadge.className = "badge bg-secondary";
        emptyBadge.textContent = "Unassigned (" + totalLeads + " leads)";
        chipsEl.appendChild(emptyBadge);
      } else {
        var base = Math.floor(totalLeads / selected.length);
        var remainder = totalLeads % selected.length;
        selected.forEach(function (cb, idx) {
          var assigned = base + (idx < remainder ? 1 : 0);
          var pill = document.createElement("span");
          pill.className = "crm-batch-pill";
          var nameSpan = document.createElement("span");
          nameSpan.textContent = cb.getAttribute("data-caller-name") || cb.getAttribute("data-caller-username") || "Caller";
          var countStrong = document.createElement("strong");
          countStrong.textContent = String(assigned);
          pill.appendChild(nameSpan);
          pill.appendChild(countStrong);
          chipsEl.appendChild(pill);
        });
      }
    }
  }

  document.querySelectorAll("[data-caller-picker]").forEach(syncCallerPicker);

  document.addEventListener("click", function (event) {
    var actionBtn = event.target.closest("[data-caller-action]");
    if (!actionBtn) return;
    var picker = actionBtn.closest("[data-caller-picker]");
    if (!picker) return;
    event.preventDefault();
    var action = actionBtn.getAttribute("data-caller-action");
    var checkState = action === "select-all";
    picker.querySelectorAll(".crm-caller-pick-input:not(:disabled)").forEach(function (cb) {
      cb.checked = checkState;
    });
    syncCallerPicker(picker);
  });

  document.addEventListener("change", function (event) {
    if (event.target && event.target.classList && event.target.classList.contains("crm-caller-pick-input")) {
      syncCallerPicker(event.target.closest("[data-caller-picker]"));
      return;
    }
    if (event.target && event.target.hasAttribute && event.target.hasAttribute("data-batch-scope-select")) {
      var form = event.target.closest("form");
      var picker = form ? form.querySelector("[data-caller-picker]") : null;
      if (picker) {
        var nextTotal =
          event.target.value === "all_active"
            ? picker.getAttribute("data-all-leads")
            : picker.getAttribute("data-unassigned-leads");
        if (nextTotal !== null) {
          picker.setAttribute("data-total-leads", nextTotal);
          syncCallerPicker(picker);
        }
      }
    }
  });
})();
