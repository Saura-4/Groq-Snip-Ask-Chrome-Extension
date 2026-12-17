let activeDialog = null;
let toastTimer = null;

function ensureToastElement() {
  let toast = document.getElementById('snipAskToast');
  if (!toast) {
    toast = document.createElement('div');
    toast.id = 'snipAskToast';
    toast.className = 'sa-toast';
    toast.setAttribute('role', 'status');
    toast.setAttribute('aria-live', 'polite');
    document.body.appendChild(toast);
  }
  return toast;
}

export function showToast(message, type = 'success') {
  const toast = ensureToastElement();
  toast.textContent = message;
  toast.className = `sa-toast sa-toast-${type} visible`;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toast.classList.remove('visible');
  }, type === 'error' ? 5000 : 2600);
}

function buildModal({ title, body, confirmText = 'OK', cancelText = 'Cancel', danger = false }) {
  const overlay = document.createElement('div');
  overlay.className = 'sa-modal-overlay';

  const dialog = document.createElement('div');
  dialog.className = 'sa-modal';
  dialog.setAttribute('role', 'dialog');
  dialog.setAttribute('aria-modal', 'true');

  if (title) {
    const heading = document.createElement('h3');
    heading.className = 'sa-modal-title';
    heading.textContent = title;
    dialog.appendChild(heading);
  }

  dialog.appendChild(body);

  const buttonRow = document.createElement('div');
  buttonRow.className = 'sa-modal-actions';

  const cancelButton = document.createElement('button');
  cancelButton.type = 'button';
  cancelButton.className = 'sa-modal-btn sa-modal-btn-secondary';
  cancelButton.textContent = cancelText;

  const confirmButton = document.createElement('button');
  confirmButton.type = 'button';
  confirmButton.className = `sa-modal-btn ${danger ? 'sa-modal-btn-danger' : 'sa-modal-btn-primary'}`;
  confirmButton.textContent = confirmText;

  buttonRow.appendChild(cancelButton);
  buttonRow.appendChild(confirmButton);
  dialog.appendChild(buttonRow);
  overlay.appendChild(dialog);

  return { overlay, dialog, confirmButton, cancelButton };
}

function openModal(options, resolve) {
  if (activeDialog) {
    activeDialog.close(false);
  }

  const { overlay, dialog, confirmButton, cancelButton } = buildModal(options);
  let settled = false;

  const close = (result) => {
    if (settled) return;
    settled = true;
    overlay.remove();
    document.removeEventListener('keydown', onKeydown, true);
    activeDialog = null;
    resolve(result);
  };

  const onKeydown = (e) => {
    if (e.key === 'Escape') {
      e.stopPropagation();
      close(null);
    }
  };

  overlay.addEventListener('mousedown', (e) => {
    if (e.target === overlay && options.dismissOnBackdrop !== false) {
      close(null);
    }
  });

  cancelButton.addEventListener('click', () => close(null));
  confirmButton.addEventListener('click', () => close('__confirmed__'));

  document.addEventListener('keydown', onKeydown, true);
  document.body.appendChild(overlay);
  activeDialog = { close };

  requestAnimationFrame(() => {
    const focusTarget = dialog.querySelector('input, textarea') || confirmButton;
    focusTarget.focus();
    if (focusTarget.select) focusTarget.select();
  });

  return { close, confirmButton, cancelButton };
}

export function confirmDialog({ title, message, confirmText = 'Confirm', cancelText = 'Cancel', danger = false } = {}) {
  return new Promise((resolve) => {
    const body = document.createElement('p');
    body.className = 'sa-modal-message';
    body.textContent = message;

    const modal = openModal({ title, body, confirmText, cancelText, danger }, (result) => {
      resolve(result === '__confirmed__');
    });

    modal.confirmButton.focus();
  });
}

export function promptDialog({ title, label, placeholder = '', defaultValue = '', confirmText = 'Save' } = {}) {
  return new Promise((resolve) => {
    const body = document.createElement('div');

    if (label) {
      const labelText = document.createElement('p');
      labelText.className = 'sa-modal-message';
      labelText.textContent = label;
      body.appendChild(labelText);
    }

    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'sa-modal-input';
    input.placeholder = placeholder;
    input.value = defaultValue;
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        modal.confirmButton.click();
      }
    });
    body.appendChild(input);

    const modal = openModal({ title, body, confirmText }, (result) => {
      if (result !== '__confirmed__') {
        resolve(null);
        return;
      }
      const value = input.value.trim();
      resolve(value || null);
    });
  });
}

export function openIssueReportModal({ onFetchPreview, onSubmit } = {}) {
  return new Promise((resolve) => {
    if (activeDialog) {
      activeDialog.close(false);
    }

    const body = document.createElement('div');

    const categoryLabel = document.createElement('label');
    categoryLabel.className = 'sa-modal-field-label';
    categoryLabel.textContent = 'Category';
    const categorySelect = document.createElement('select');
    categorySelect.className = 'sa-modal-select';
    [
      { value: 'bug', label: 'Bug' },
      { value: 'provider', label: 'Provider / Model issue' },
      { value: 'feature', label: 'Feature request' },
      { value: 'other', label: 'Other' }
    ].forEach((opt) => {
      const optionEl = document.createElement('option');
      optionEl.value = opt.value;
      optionEl.textContent = opt.label;
      categorySelect.appendChild(optionEl);
    });
    body.append(categoryLabel, categorySelect);

    const quickTags = [
      'Timed out / slow',
      'API key / rate limit',
      'OCR / snip issue',
      'UI / overlay bug'
    ];
    let selectedTag = '';
    const chipsWrap = document.createElement('div');
    chipsWrap.className = 'sa-issue-chips';
    const chipButtons = quickTags.map((tag) => {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'sa-issue-chip';
      chip.textContent = tag;
      chip.addEventListener('click', () => {
        if (selectedTag === tag) {
          selectedTag = '';
          chip.classList.remove('active');
        } else {
          selectedTag = tag;
          chipButtons.forEach((btn) => btn.classList.toggle('active', btn === chip));
        }
      });
      chipsWrap.appendChild(chip);
      return chip;
    });
    body.appendChild(chipsWrap);

    const noteLabel = document.createElement('label');
    noteLabel.className = 'sa-modal-field-label';
    noteLabel.textContent = 'Description';
    const noteTextarea = document.createElement('textarea');
    noteTextarea.className = 'sa-modal-textarea';
    noteTextarea.maxLength = 1000;
    noteTextarea.placeholder = 'Describe the issue or feedback...';
    body.append(noteLabel, noteTextarea);

    const contactLabel = document.createElement('label');
    contactLabel.className = 'sa-modal-field-label';
    contactLabel.textContent = 'Contact (optional)';
    const contactInput = document.createElement('input');
    contactInput.type = 'text';
    contactInput.className = 'sa-modal-input';
    contactInput.maxLength = 120;
    contactInput.placeholder = 'Email or Discord (only if you want a reply)';
    body.append(contactLabel, contactInput);

    const composeUserNote = () => {
      const text = noteTextarea.value.trim();
      if (selectedTag && text) return `[${selectedTag}] ${text}`;
      if (selectedTag) return `[${selectedTag}]`;
      return text;
    };

    const privacyNote = document.createElement('p');
    privacyNote.className = 'sa-modal-privacy';
    privacyNote.textContent = 'No API keys, screenshots, prompts, or page URLs are sent.';
    body.appendChild(privacyNote);

    const diagnosticsDetails = document.createElement('details');
    diagnosticsDetails.className = 'sa-modal-diagnostics';
    const diagnosticsSummary = document.createElement('summary');
    diagnosticsSummary.textContent = 'Included diagnostics';
    const diagnosticsPre = document.createElement('pre');
    diagnosticsPre.textContent = 'Loading diagnostics...';
    diagnosticsDetails.append(diagnosticsSummary, diagnosticsPre);
    body.appendChild(diagnosticsDetails);

    const errorLine = document.createElement('p');
    errorLine.className = 'sa-modal-error';
    body.appendChild(errorLine);

    const { overlay, dialog, confirmButton, cancelButton } = buildModal({
      title: 'Report an issue',
      body,
      confirmText: 'Send report',
      cancelText: 'Cancel'
    });

    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'sa-modal-btn sa-modal-btn-secondary';
    copyBtn.textContent = 'Copy details';
    copyBtn.style.display = 'none';
    confirmButton.parentElement.insertBefore(copyBtn, cancelButton);

    let settled = false;
    let cachedPreview = '';

    const loadPreview = async () => {
      try {
        const preview = await onFetchPreview?.({
          category: categorySelect.value,
          userNote: composeUserNote(),
          contact: contactInput.value.trim()
        });
        cachedPreview = preview ? JSON.stringify(preview, null, 2) : '';
      } catch {
        cachedPreview = '';
      }
      diagnosticsPre.textContent = cachedPreview || 'Unavailable';
    };

    diagnosticsDetails.addEventListener('toggle', () => {
      if (diagnosticsDetails.open) {
        void loadPreview();
      }
    });

    const close = (result) => {
      if (settled) return;
      settled = true;
      overlay.remove();
      document.removeEventListener('keydown', onKeydown, true);
      activeDialog = null;
      resolve(result);
    };

    const onKeydown = (e) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        close(false);
      }
    };

    overlay.addEventListener('mousedown', (e) => {
      if (e.target === overlay) {
        close(false);
      }
    });

    cancelButton.addEventListener('click', () => close(false));

    copyBtn.addEventListener('click', async () => {
      if (!cachedPreview) {
        await loadPreview();
      }
      try {
        await navigator.clipboard.writeText(cachedPreview || composeUserNote());
        copyBtn.textContent = 'Copied!';
        setTimeout(() => { copyBtn.textContent = 'Copy details'; }, 1800);
      } catch {
        errorLine.textContent = 'Could not copy to clipboard.';
        errorLine.style.display = 'block';
      }
    });

    confirmButton.addEventListener('click', async () => {
      const rawNote = noteTextarea.value.trim();
      if (!selectedTag && rawNote.length < 10) {
        errorLine.textContent = 'Pick a quick tag or enter at least 10 characters.';
        errorLine.style.display = 'block';
        noteTextarea.focus();
        return;
      }

      const userNote = composeUserNote();
      const contact = contactInput.value.trim();

      errorLine.style.display = 'none';
      confirmButton.disabled = true;
      cancelButton.disabled = true;
      noteTextarea.disabled = true;
      categorySelect.disabled = true;
      contactInput.disabled = true;
      chipButtons.forEach((btn) => { btn.disabled = true; });
      confirmButton.textContent = 'Sending...';

      try {
        const result = await onSubmit?.({
          category: categorySelect.value,
          userNote,
          contact
        });

        if (result?.success) {
          close(true);
          return;
        }
        throw new Error(result?.error || 'Could not send report.');
      } catch (err) {
        confirmButton.disabled = false;
        cancelButton.disabled = false;
        noteTextarea.disabled = false;
        categorySelect.disabled = false;
        contactInput.disabled = false;
        chipButtons.forEach((btn) => { btn.disabled = false; });
        confirmButton.textContent = 'Send report';
        errorLine.textContent = err?.message || 'Could not send report.';
        errorLine.style.display = 'block';
        copyBtn.style.display = 'inline-block';
      }
    });

    document.addEventListener('keydown', onKeydown, true);
    document.body.appendChild(overlay);
    activeDialog = { close };
    requestAnimationFrame(() => noteTextarea.focus());
  });
}
