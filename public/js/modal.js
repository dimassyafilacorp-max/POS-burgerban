const CustomModal = (() => {
  let overlayEl = null;

  // Template SVG Icon
  const icons = {
    error: `<svg fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z"/></svg>`,
    warning: `<svg fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 8v4m0 4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z"/></svg>`,
    success: `<svg fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M5 13l4 4L19 7"/></svg>`,
    info: `<svg fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M13 16h-1v-4h-1m1-4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z"/></svg>`
  };

  // Inisialisasi Elemen Modal jika belum ada
  function init() {
    if (overlayEl) return;

    overlayEl = document.createElement('div');
    overlayEl.className = 'custom-modal-overlay';
    overlayEl.innerHTML = `
      <div class="custom-modal-card">
        <div class="modal-icon-wrap" id="customModalIcon"></div>
        <div class="modal-title" id="customModalTitle">Title</div>
        <div class="modal-message" id="customModalMessage">Message content goes here.</div>
        <div class="modal-actions" id="customModalActions"></div>
      </div>
    `;
    document.body.appendChild(overlayEl);
  }

  /**
   * Fungsi Utama Modal
   * @param {Object} options Config modal
   * @returns {Promise<boolean>} Resolves true jika diklik konfirmasi, false jika batal
   */
  function show({
    type = 'info', // 'error' | 'warning' | 'success' | 'info'
    title = 'Pemberitahuan',
    message = '',
    confirmText = 'OK',
    cancelText = null, // Jika diisi, tombol Batal akan muncul
  }) {
    init();

    return new Promise((resolve) => {
      const iconWrap = document.getElementById('customModalIcon');
      const titleEl = document.getElementById('customModalTitle');
      const msgEl = document.getElementById('customModalMessage');
      const actionsWrap = document.getElementById('customModalActions');

      // Set Icon & Style
      iconWrap.className = `modal-icon-wrap ${type}`;
      iconWrap.innerHTML = icons[type] || icons.info;

      // Set Teks
      titleEl.innerText = title;
      msgEl.innerHTML = message; // Mendukung HTML sederhana seperti <b>

      // Reset Actions
      actionsWrap.innerHTML = '';

      // Tambah Tombol Batal jika ada
      if (cancelText) {
        const btnCancel = document.createElement('button');
        btnCancel.className = 'modal-btn modal-btn-cancel';
        btnCancel.innerText = cancelText;
        btnCancel.onclick = () => {
          close();
          resolve(false);
        };
        actionsWrap.appendChild(btnCancel);
      }

      // Tombol Konfirmasi Utama
      const btnConfirm = document.createElement('button');
      btnConfirm.className = `modal-btn modal-btn-confirm ${type === 'error' ? 'error' : ''}`;
      btnConfirm.innerText = confirmText;
      btnConfirm.onclick = () => {
        close();
        resolve(true);
      };
      actionsWrap.appendChild(btnConfirm);

      // Tampilkan Modal
      requestAnimationFrame(() => {
        overlayEl.classList.add('active');
      });
    });
  }

  function close() {
    if (overlayEl) {
      overlayEl.classList.remove('active');
    }
  }

  return { show };
})();