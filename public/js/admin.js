// ===== Admin JavaScript =====

function renderSidebar(activePage) {
  const sidebar = document.getElementById('sidebar');
  if (!sidebar) return;

  const storeName = document.documentElement.getAttribute('data-store-name') || 'Store';

  // 网页游戏后台：仅保留游戏仪表盘、充值订单、收款账户与系统设置。
  // 商品 / 分类 / 物流 / 提款入口已按需求移除。
  const menuItems = [
    { section: '游戏管理', items: [
      { key: 'dashboard', icon: '&#128202;', label: '游戏仪表盘', href: '/admin/dashboard' },
      { key: 'orders', icon: '&#128722;', label: '充值订单', href: '/admin/orders' },
      { key: 'players', icon: '&#128101;', label: '游戏玩家', href: '/admin/players' },
    ]},
    { section: '收款设置', items: [
      { key: 'payment-accounts', icon: '&#128179;', label: '收款账户', href: '/admin/payment-accounts' },
      { key: 'payment-secrets', icon: '&#128273;', label: '支付密钥', href: '/admin/payment-secrets' },
    ]},
    { section: '系统设置', items: [
      { key: 'settings', icon: '&#9881;', label: '游戏设置', href: '/admin/settings' },
      { key: 'change-password', icon: '&#128274;', label: '修改密码', href: '/admin/change-password' },
    ]},
  ];

  let html = `
    <div class="sidebar-header">
      <div class="logo">Word0001<br><span style="font-size:12px;font-weight:400;">Word0001 管理后台</span></div>
    </div>
    <nav class="sidebar-nav">
  `;

  menuItems.forEach(section => {
    html += `<div class="nav-section-title">${section.section}</div>`;
    section.items.forEach(item => {
      html += `
        <a href="${item.href}" class="nav-item ${item.key === activePage ? 'active' : ''}">
          <span class="icon">${item.icon}</span>
          <span>${item.label}</span>
        </a>
      `;
    });
  });

  html += `
    </nav>
    <div style="padding:20px;">
      <a href="/" target="_blank" class="nav-item" style="background:rgba(255,255,255,0.05); border-radius:8px;">
        <span class="icon">&#128279;</span>
        <span>进入游戏</span>
      </a>
    </div>
  `;

  sidebar.innerHTML = html;
}

// Image upload helper
function uploadImages(input, previewContainerId, hiddenInputId) {
  const files = input.files;
  if (!files || files.length === 0) return;

  const formData = new FormData();
  for (let i = 0; i < files.length; i++) {
    formData.append('files', files[i]);
  }

  fetch('/api/upload', {
    method: 'POST',
    body: formData
  })
  .then(r => r.json())
  .then(data => {
    if (data.success) {
      const container = document.getElementById(previewContainerId);
      const hiddenInput = document.getElementById(hiddenInputId);
      let currentImages = [];
      try { currentImages = JSON.parse(hiddenInput.value || '[]'); } catch {}
      
      data.files.forEach(f => {
        currentImages.push(f.url);
        const div = document.createElement('div');
        div.className = 'image-preview';
        div.innerHTML = `
          <img src="${f.url}" alt="${f.name}">
          <button type="button" class="remove-img" onclick="removeImage(this, '${f.url}', '${hiddenInputId}')">x</button>
        `;
        container.appendChild(div);
      });
      
      hiddenInput.value = JSON.stringify(currentImages);
    }
  })
  .catch(err => {
    alert('上传失败：' + err.message);
  });
}

function removeImage(btn, url, hiddenInputId) {
  const hiddenInput = document.getElementById(hiddenInputId);
  let images = [];
  try { images = JSON.parse(hiddenInput.value || '[]'); } catch {}
  images = images.filter(u => u !== url);
  hiddenInput.value = JSON.stringify(images);
  btn.parentElement.remove();
}

function confirmDelete(formId) {
  if (confirm('确定要删除此项吗？此操作不可撤销。')) {
    document.getElementById(formId).submit();
  }
}

// Init
document.addEventListener('DOMContentLoaded', () => {
});
