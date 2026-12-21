(() => {
  const $ = (sel, root = document) => root.querySelector(sel);
  const state = { boot: null, admin: false, tab: 'overview', applyingRoute: false, adminMissingOnly: false };

  function toast(msg) {
    const el = $('#toast');
    el.textContent = msg;
    el.classList.add('on');
    clearTimeout(toast.timer);
    toast.timer = setTimeout(() => el.classList.remove('on'), 2000);
  }

  async function copyText(text, okMsg, failMsg) {
    try {
      await navigator.clipboard.writeText(text);
      toast(okMsg);
      return;
    } catch {}
    const input = document.createElement('textarea');
    input.value = text;
    input.setAttribute('readonly', '');
    input.style.position = 'fixed';
    input.style.left = '-9999px';
    document.body.appendChild(input);
    input.select();
    const ok = document.execCommand('copy');
    input.remove();
    toast(ok ? okMsg : failMsg);
  }

  async function api(url, options = {}) {
    const res = await fetch(url, {
      credentials: 'same-origin',
      headers: options.body instanceof FormData ? undefined : { 'Content-Type': 'application/json' },
      ...options,
    });
    const data = await res.json().catch(() => ({ ok: false, error: '服务器没有返回数据' }));
    if (!res.ok || data.ok === false) throw new Error(data.error || '请求失败');
    return data;
  }

  function show(id) {
    document.querySelectorAll('.screen').forEach((el) => el.classList.remove('on'));
    $(`#${id}`).classList.add('on');
    window.scrollTo(0, 0);
  }

  function go(name) {
    if (name === 'admin') return openAdmin();
    if (name === 'reg') {
      setRoute('#/reg');
      return renderReg();
    }
    if (name === 'home') setRoute('');
    show(name);
  }

  function setRoute(hash) {
    const next = hash || '';
    if ((location.hash || '') === next) return;
    state.applyingRoute = true;
    if (next) location.hash = next;
    else {
      history.replaceState(null, '', `${location.pathname}${location.search}`);
      state.applyingRoute = false;
    }
  }

  function resultHash(account) {
    return `#/r/${encodeURIComponent(account)}`;
  }

  function fmtMD(value) {
    const parts = String(value || '').split('-');
    return parts.length >= 3 ? `${Number(parts[1])}-${Number(parts[2])}` : String(value || '');
  }

  function openItems() {
    return (state.boot?.settings?.opens || []).filter((item) => item.state?.status === 'open');
  }

  function openStateOf(item) {
    if (!item) return { status: 'closed', text: '未开放' };
    if (item.forced) return { status: 'open', text: '登记中' };
    if (!item.enabled) return { status: 'closed', text: '未开放' };
    const today = new Date().toISOString().slice(0, 10);
    if (item.from && today < item.from) {
      const days = Math.round((new Date(item.from) - new Date(today)) / 86400000);
      return { status: 'soon', text: days <= 0 ? '今天开启' : `${days} 天后开启`, days };
    }
    if (item.to && today > item.to) return { status: 'closed', text: '已结束' };
    return { status: 'open', text: '登记中' };
  }

  function qrSrc(item) {
    return item?.qr || '/images/qr-form.svg';
  }

  function helpText() {
    const names = contacts().map((item) => item.name);
    if (names.length) return names.join('、');
    return (state.boot?.settings?.help || '').replace(/\s*\/\s*/g, '、');
  }

  function contacts() {
    return Array.isArray(state.boot?.settings?.contacts) ? state.boot.settings.contacts : [];
  }

  function contactsHtml() {
    const list = contacts();
    if (!list.length) return '';
    return `<div class="contacts panel"><div class="ttl">找不到或单号异常，直接联系</div>${list.map((item) => `
      <div class="contact">
        <div>
          <div class="name">${escapeHtml(item.name)}</div>
          <div class="id">抖音号 ${escapeHtml(item.douyinId)}</div>
        </div>
        <div class="acts">
          <button type="button" class="copy-id" data-id="${escapeHtml(item.douyinId)}">复制抖音号</button>
          <a href="${escapeHtml(item.url)}" target="_blank" rel="noopener noreferrer">打开主页</a>
        </div>
      </div>`).join('')}</div>`;
  }

  function bindContactActions(root) {
    root.querySelectorAll('.copy-id').forEach((btn) => {
      btn.onclick = () => copyText(btn.dataset.id, '抖音号已复制', '复制失败，请长按抖音号手动复制');
    });
  }

  function renderContacts() {
    const el = $('#homeContacts');
    if (!el) return;
    el.innerHTML = contactsHtml();
    bindContactActions(el);
  }

  async function boot() {
    state.boot = await api('/api/bootstrap');
    const s = state.boot.settings;
    $('#siteName').textContent = s.siteName;
    $('#siteSub').textContent = s.siteSub;
    $('#queryHint').innerHTML = `${escapeHtml(s.queryHint)}<br>查不到自己的？找 ${escapeHtml(helpText())}`;
    $('#updLine').textContent = `数据更新 ${s.updatedAt || '-'} · 已收录 ${state.boot.periodCount} 期登记`;
    const open = (s.opens || []).find((item) => item.state?.status === 'open');
    $('#btnReg').textContent = open ? `本期在登记：${open.kind} · ${open.label} ›` : '看登记开放时间 ›';
    $('#missHelp').textContent = `还是不对？直接找 ${helpText()}`;
    renderContacts();
    routeHash();
  }

  function routeHash() {
    if (state.applyingRoute) {
      state.applyingRoute = false;
      return;
    }
    const hash = location.hash.replace(/^#/, '') || '/';
    if (hash === '/admin') return openAdmin();
    if (hash === '/reg') return renderReg();
    if (hash.startsWith('/r/')) {
      const account = decodeURIComponent(hash.slice(3));
      $('#accInput').value = account;
      return query({ fromRoute: true });
    }
    show('home');
  }

  async function query(options = {}) {
    const account = $('#accInput').value.trim().replace(/^@/, '').replace(/\s+/g, '');
    if (!account) return toast('先填抖音号');
    try {
      const data = await api('/api/query', { method: 'POST', body: JSON.stringify({ account }) });
      if (!options.fromRoute) setRoute(resultHash(account));
      if (!data.found) return show('miss');
      renderResult(data, account);
      const lnk = $('#lnkReg2');
      if (lnk) lnk.textContent = openItems().length ? '去填 WPS 表单 ›' : '看开放时间 ›';
    } catch (err) {
      toast(err.message);
    }
  }

  function isAbnormalTracking(tracking) {
    return /^176\d+$/.test(String(tracking || '').trim());
  }

  function carrierOf(tracking) {
    const text = String(tracking || '').trim().toUpperCase();
    if (!text || isAbnormalTracking(text)) return '';
    if (text.startsWith('ST') || text.startsWith('772')) return '申通';
    return '圆通';
  }

  function statusTag(items) {
    const abnormal = items.filter((x) => isAbnormalTracking(x.tracking)).length;
    const shipped = items.filter((x) => x.tracking && !isAbnormalTracking(x.tracking)).length;
    const pending = items.filter((x) => x.status === 'pending').length;
    if (abnormal === items.length) return ['异常', 'warn'];
    if (abnormal) return [`${abnormal} 项异常`, 'warn'];
    if (shipped === items.length) return ['单号', 'ship'];
    if (pending && !shipped) return ['待确认', 'warn'];
    if (pending) return [`${pending} 项待确认`, 'warn'];
    if (!shipped) return ['待发货', 'wait'];
    return [`${shipped} 项有单号`, 'part'];
  }

  function renderResult(data, account) {
    const latestDesc = data.groups.find((g) => g.description)?.description || '';
    const shareUrl = `${location.origin}${location.pathname}${resultHash(account)}`;
    const html = [
      `<div class="acct"><div class="avatar">🍟</div><div><div>${escapeHtml(data.nickname)}</div><div class="hint">${escapeHtml(data.account)}</div></div></div>`,
      `<div class="sharebar"><button class="share" id="btnShare">复制查询链接</button></div>`,
      latestDesc ? `<div class="banner">${escapeHtml(latestDesc)}</div>` : '',
      ...data.groups.map((group) => {
        const [tag, cls] = statusTag(group.items);
        return `<div class="card"><div class="card-top"><div><div class="period">${escapeHtml(group.label)}</div><div class="kind">${escapeHtml(group.kind)} · ${group.items.length} 项</div></div><div class="tag ${cls}">${tag}</div></div>${
          group.items.map((item) => {
            const abnormal = isAbnormalTracking(item.tracking);
            const carrier = carrierOf(item.tracking);
            const sto = carrier === '申通';
            const right = item.tracking
              ? `${carrier ? `<span class="carrier ${sto ? 'sto' : 'yto'}">${carrier}</span>` : ''}
                 <span class="no ${abnormal ? 'bad' : ''} ${sto ? 'sto' : ''}">${escapeHtml(item.tracking)}</span>
                 ${abnormal ? '<span class="pending warn">异常</span>' : ''}
                 <button class="copy" data-no="${escapeHtml(item.tracking)}">复制</button>`
              : `<span class="pending ${item.pending ? 'warn' : ''}">${item.pending ? '待确认' : '待发货'}</span>`;
            const tip = abnormal
              ? `<div class="rowtip">单号异常，请找 ${helpText()} 确认</div>`
              : (item.pending ? `<div class="rowtip">${escapeHtml(item.note || `登记材料待确认，请找 ${helpText()}`)}</div>` : '');
            return `<div class="row ${abnormal ? 'warn' : ''}"><span class="item">${escapeHtml(item.item)}</span>${right}</div>${tip}`;
          }).join('')
        }</div>`;
      }),
      `<div class="foot">共 ${data.groups.length} 期 · 数据更新至 ${escapeHtml(data.settings.updatedAt || '')}</div>`,
    ];
    $('#resultBody').innerHTML = html.join('');
    $('#resultBody').querySelectorAll('.copy').forEach((btn) => {
      btn.onclick = () => copyText(btn.dataset.no, '单号已复制', '复制失败，请长按单号手动复制');
    });
    const shareBtn = $('#btnShare');
    if (shareBtn) shareBtn.onclick = () => copyText(shareUrl, '查询链接已复制', '复制失败，请长按地址栏手动复制');
    show('result');
  }

  function renderReg() {
    const opens = state.boot.settings.opens || [];
    const current = opens.filter((item) => item.state?.status === 'open');
    if (!current.length) {
      const soon = opens
        .filter((item) => item.state?.status === 'soon')
        .sort((a, b) => String(a.from || '').localeCompare(String(b.from || '')))[0];
      $('#regBody').innerHTML = `<div class="empty">
        <div class="empty-icon">🍟</div>
        <h2>现在没有正在登记的</h2>
        <p class="hint">${soon ? `${escapeHtml(soon.kind)} · ${escapeHtml(soon.label)} 还有 ${soon.state.days} 天开启` : '到了开放时间，这里会自己出现'}</p>
        <div class="sched">
          ${soon ? `<div class="srow"><span>${escapeHtml(soon.kind)} · ${escapeHtml(soon.label)}</span><span class="sv open">${escapeHtml(fmtMD(soon.from))} 开启</span></div>` : ''}
          <div class="srow"><span>等级礼</span><span class="sv">每月 15 号开启</span></div>
          <div class="srow"><span>会员礼</span><span class="sv">每两个月一次，15 号开启</span></div>
          <div class="srow"><span>活动打榜</span><span class="sv">按活动时间单独开</span></div>
        </div>
        <button class="btn ghost" data-go="home">先去看看我的礼物进度 ›</button>
        <p class="hint">有问题找 ${escapeHtml(helpText())}</p>
      </div>`;
      show('reg');
      return;
    }
    const qr = qrSrc(current[0]);
    const sharedForm = current.every((item) => (item.formUrl || '') === (current[0].formUrl || '')) ? (current[0].formUrl || '') : '';
    $('#regBody').innerHTML = `
      <p class="hint reg-sub">现在开着 ${current.length} 项，填写收集走 WPS 表单。填完回来这里查进度</p>
      ${current.map((item) => `<div class="card reg-card"><div class="card-top"><div>
        <div class="period">${escapeHtml(item.kind)} · ${escapeHtml(item.label)}</div>
        <div class="kind">${escapeHtml(fmtMD(item.from))} 开启 · ${escapeHtml(fmtMD(item.to))} 截止</div>
      </div><div class="tag ship">登记中</div></div>
      ${item.desc ? `<div class="row"><span class="item">${escapeHtml(item.desc)}</span></div>` : ''}
      ${!sharedForm && item.formUrl ? `<a class="btn" href="${escapeHtml(item.formUrl)}" target="_blank" rel="noopener noreferrer">打开 WPS 表单</a>` : ''}</div>`).join('')}
      ${sharedForm ? `<div class="block"><a class="btn" href="${escapeHtml(sharedForm)}" target="_blank" rel="noopener noreferrer">打开 WPS 表单</a></div>` : ''}
      ${current.some((item) => item.formUrl) ? '' : '<p class="hint reg-sub">后台补上 WPS 表单链接后，这里会出现打开按钮。</p>'}
      <div class="qrpanel">
        <div class="qrimg"><img src="${escapeHtml(qr)}" alt="WPS 表单二维码"></div>
        <div class="qcap">长按二维码，打开 WPS 表单</div>
        <div class="qsug">${current.some((item) => item.formUrl) ? '电脑上也可以直接点打开按钮。' : ''}填完回来这里查进度</div>
      </div>
      <div class="foot">每期 WPS 表单和二维码可能不同，以这里为准</div>`;
    show('reg');
  }

  async function openAdmin() {
    const me = await api('/api/admin/me');
    state.admin = me.admin;
    $('#btnLogout').hidden = !state.admin;
    if (!state.admin) {
      $('#adminBody').innerHTML = `<div class="block"><div class="label">管理口令</div><input id="pwd" type="password"><button class="btn" id="btnLogin">进入</button></div>`;
      $('#btnLogin').onclick = login;
      show('admin');
      return;
    }
    await renderAdmin();
  }

  async function login() {
    try {
      await api('/api/admin/login', { method: 'POST', body: JSON.stringify({ password: $('#pwd').value }) });
      state.admin = true;
      $('#btnLogout').hidden = false;
      await renderAdmin();
    } catch (err) {
      toast(err.message);
    }
  }

  async function renderAdmin(cached) {
    const data = cached || await api('/api/admin/overview');
    if (state.tab === 'regs') {
      state.adminOpens = (state.adminOpens || data.settings.opens || []).map((item) => ({ ...item }));
      data.settings.opens = state.adminOpens;
    } else {
      state.adminOpens = null;
    }
    const tabs = `<div class="tabs">
      <button class="tab ${state.tab === 'overview' ? 'on' : ''}" data-tab="overview">概览</button>
      <button class="tab ${state.tab === 'import' ? 'on' : ''}" data-tab="import">导入</button>
      <button class="tab ${state.tab === 'regs' ? 'on' : ''}" data-tab="regs">登记</button>
      <button class="tab ${state.tab === 'settings' ? 'on' : ''}" data-tab="settings">设置</button>
    </div>`;
    let body = '';
    if (state.tab === 'overview') {
      body = `<div class="block">
        <div class="stat"><span>记录数</span><span>${data.totals.records}</span></div>
        <div class="stat"><span>账号数</span><span>${data.totals.accounts}</span></div>
        <div class="stat"><span>已有单号</span><span>${data.totals.shipped}</span></div>
        <div class="stat"><span>待发货</span><span>${data.totals.waiting}</span></div>
        <div class="stat"><span>待确认</span><span>${data.totals.pending}</span></div>
        <div class="stat"><span>缺抖音号</span><span>${data.totals.missing_account}</span></div>
        <div class="stat"><span>开放登记</span><span>${(data.settings.opens || []).filter((item) => item.state?.status === 'open').length} 项</span></div>
      </div>
      <div class="block table">${data.periods.map((p) => `<div>${escapeHtml(p.label)} · ${p.records} 条 · ${p.shipped} 有单号 · ${p.waiting} 待发货${p.missing_account ? ` · ${p.missing_account} 缺号` : ''}</div>`).join('')}</div>
      <div class="block">
        <div class="label">搜索记录</div>
        <input id="adminQ" placeholder="抖音号 / 昵称 / 单号">
        <button class="btn" id="btnSearch">搜索</button>
        <button class="btn ghost" id="btnMissing">只看缺抖音号</button>
        <p class="hint">可直接改抖音号和单号，保存后粉丝就能查到。</p>
        <div id="searchOut" class="table"></div>
      </div>`;
    } else if (state.tab === 'import') {
      body = `<div class="block">
        <p class="hint">支持 PDF / xlsx / csv。同一期再次导入会覆盖该期旧记录。隐藏姓名和手机号不会入库。</p>
        <div class="label">期次名称</div><input id="impLabel" placeholder="例如 2026年10+11月登记">
        <div class="label" style="margin-top:10px">类型</div><input id="impKind" placeholder="等级礼 / 会员礼">
        <div class="label" style="margin-top:10px">本期说明</div><textarea id="impDesc"></textarea>
        <div class="label" style="margin-top:10px">文件</div><input id="impFile" type="file" accept=".pdf,.xlsx,.xls,.csv">
        <button class="btn" id="btnImport">开始导入</button>
        <button class="btn ghost" id="btnReimport">重新导入本地 PDF 目录</button>
      </div>`;
    } else if (state.tab === 'regs') {
      const opens = data.settings.opens || [];
      body = `<p class="hint" style="margin:8px 16px 0">填写收集走 WPS 表单。这里改开放窗口、表单链接和二维码，保存后粉丝页立刻生效。</p>${opens.map((item, i) => {
        const st = item.state || openStateOf(item);
        return `<div class="block" data-open="${i}">
          <div class="stat"><span>${escapeHtml(item.kind)} · ${escapeHtml(item.label)}</span><span>${escapeHtml(st.text || '')}</span></div>
          <div class="row2" style="margin-top:10px">
            <select class="cfg" data-f="kind">${['等级礼', '会员礼', '活动打榜'].map((kind) => `<option${item.kind === kind ? ' selected' : ''}>${kind}</option>`).join('')}${['等级礼', '会员礼', '活动打榜'].includes(item.kind) ? '' : `<option selected>${escapeHtml(item.kind)}</option>`}</select>
            <input class="cfg" data-f="label" value="${escapeHtml(item.label)}" placeholder="期次名">
          </div>
          <div class="label" style="margin-top:10px">开始 / 结束</div>
          <div class="row2">
            <input class="cfg" data-f="from" type="date" value="${escapeHtml(item.from || '')}">
            <input class="cfg" data-f="to" type="date" value="${escapeHtml(item.to || '')}">
          </div>
          <div class="label" style="margin-top:10px">这期要填什么</div>
          <input class="cfg" data-f="desc" value="${escapeHtml(item.desc || '')}" placeholder="一句话说明">
          <div class="label" style="margin-top:10px">WPS 表单链接</div>
          <input class="cfg" data-f="formUrl" value="${escapeHtml(item.formUrl || '')}" placeholder="https://f.wps.cn/... 或 https://www.kdocs.cn/...">
          <div class="label" style="margin-top:10px">WPS 表单二维码（图片地址，或上传）</div>
          <input class="cfg" data-f="qr" value="${escapeHtml(item.qr || '/images/qr-form.svg')}" placeholder="/images/qr-form.svg 或 https://...">
          <input type="file" class="cfg-qr" accept="image/*" data-i="${i}" style="margin-top:8px">
          <div class="switch"><span>立即开放（临时开关）</span><button type="button" class="tog cfg-tog ${item.forced ? 'on' : ''}" data-i="${i}"></button></div>
          <div class="switch"><span>启用这一项</span><button type="button" class="tog cfg-en ${item.enabled ? 'on' : ''}" data-i="${i}"></button></div>
        </div>`;
      }).join('')}
      <div class="block">
        <button class="btn ghost" id="btnAddOpen">+ 新增一项登记</button>
        <button class="btn" id="btnSaveOpens">保存全部</button>
      </div>`;
    } else {
      const s = data.settings;
      body = `<div class="block">
        <div class="label">站点名</div><input id="setName" value="${escapeHtml(s.siteName)}">
        <div class="label" style="margin-top:10px">查询提示</div><input id="setHint" value="${escapeHtml(s.queryHint)}">
        ${(s.contacts || []).map((item, i) => `
          <div class="label" style="margin-top:14px">${escapeHtml(item.name)} · 名称</div>
          <input class="set-contact-name" data-i="${i}" value="${escapeHtml(item.name)}">
          <div class="label" style="margin-top:10px">抖音号</div>
          <input class="set-contact-id" data-i="${i}" value="${escapeHtml(item.douyinId)}">
          <div class="label" style="margin-top:10px">主页链接</div>
          <input class="set-contact-url" data-i="${i}" value="${escapeHtml(item.url)}">
        `).join('')}
        <button class="btn" id="btnSaveSet">保存设置</button>
      </div>`;
    }
    $('#adminBody').innerHTML = tabs + body;
    $('#adminBody').querySelectorAll('.tab').forEach((btn) => {
      btn.onclick = () => { state.tab = btn.dataset.tab; state.adminOpens = null; renderAdmin(); };
    });
    const searchBtn = $('#btnSearch');
    if (searchBtn) searchBtn.onclick = () => { state.adminMissingOnly = false; searchRecords(); };
    const missingBtn = $('#btnMissing');
    if (missingBtn) missingBtn.onclick = () => {
      $('#adminQ').value = '';
      state.adminMissingOnly = true;
      searchRecords();
    };
    const importBtn = $('#btnImport');
    if (importBtn) importBtn.onclick = importFile;
    const reimportBtn = $('#btnReimport');
    if (reimportBtn) reimportBtn.onclick = reimportSource;
    const saveBtn = $('#btnSaveSet');
    if (saveBtn) saveBtn.onclick = saveSettings;
    bindOpenSettings();
    show('admin');
  }

  function collectOpens() {
    return [...document.querySelectorAll('[data-open]')].map((box, i) => {
      const current = (state.adminOpens || [])[i] || {};
      const read = (field) => box.querySelector(`.cfg[data-f="${field}"]`)?.value.trim() || '';
      return {
        id: current.id || `open-${Date.now()}-${i}`,
        kind: read('kind'),
        label: read('label'),
        from: read('from'),
        to: read('to'),
        desc: read('desc'),
        qr: read('qr') || '/images/qr-form.svg',
        formUrl: read('formUrl'),
        enabled: !!current.enabled,
        forced: !!current.forced,
      };
    });
  }

  function bindOpenSettings() {
    const saveOpensBtn = $('#btnSaveOpens');
    if (!saveOpensBtn) return;
    saveOpensBtn.onclick = saveOpens;
    const addBtn = $('#btnAddOpen');
    if (addBtn) {
      addBtn.onclick = () => {
        state.adminOpens = collectOpens();
        const today = new Date().toISOString().slice(0, 10);
        state.adminOpens.push({
          id: `open-${Date.now()}`,
          kind: '活动打榜',
          label: '新的一期',
          from: today,
          to: today,
          desc: '',
          qr: '/images/qr-form.svg',
          formUrl: '',
          enabled: true,
          forced: true,
        });
        renderAdminFromOpens();
      };
    }
    $('#adminBody').querySelectorAll('.cfg-tog').forEach((btn) => {
      btn.onclick = () => {
        state.adminOpens = collectOpens();
        const item = state.adminOpens[+btn.dataset.i];
        if (!item) return;
        item.forced = !item.forced;
        renderAdminFromOpens();
      };
    });
    $('#adminBody').querySelectorAll('.cfg-en').forEach((btn) => {
      btn.onclick = () => {
        state.adminOpens = collectOpens();
        const item = state.adminOpens[+btn.dataset.i];
        if (!item) return;
        item.enabled = !item.enabled;
        renderAdminFromOpens();
      };
    });
    $('#adminBody').querySelectorAll('.cfg-qr').forEach((input) => {
      input.onchange = () => uploadQr(input);
    });
  }

  async function renderAdminFromOpens() {
    const data = await api('/api/admin/overview');
    data.settings.opens = (state.adminOpens || data.settings.opens || []).map((item) => ({
      ...item,
      state: item.state,
    }));
    await renderAdmin(data);
  }

  async function saveOpens() {
    try {
      const opens = collectOpens();
      await api('/api/admin/settings', { method: 'POST', body: JSON.stringify({ opens }) });
      state.boot = await api('/api/bootstrap');
      state.adminOpens = null;
      toast('已保存，立刻生效');
      renderAdmin();
    } catch (err) {
      toast(err.message);
    }
  }

  async function uploadQr(input) {
    const file = input.files[0];
    if (!file) return;
    const fd = new FormData();
    fd.append('file', file);
    try {
      const data = await api('/api/admin/qr', { method: 'POST', body: fd });
      const box = input.closest('[data-open]');
      const field = box?.querySelector('.cfg[data-f="qr"]');
      if (field) field.value = data.url;
      toast('二维码已上传，记得保存全部');
    } catch (err) {
      toast(err.message);
    }
  }

  async function searchRecords() {
    const q = $('#adminQ').value.trim();
    const params = new URLSearchParams({ limit: '50' });
    if (q) params.set('q', q);
    if (state.adminMissingOnly) params.set('missing', '1');
    const data = await api(`/api/admin/records?${params.toString()}`);
    $('#searchOut').innerHTML = (data.rows.map((r) => `
      <div class="edit-rec" data-id="${r.id}">
        <div>${escapeHtml(r.label)} · ${escapeHtml(r.item)} · ${escapeHtml(r.nickname || '无昵称')}</div>
        <div class="label">抖音号</div>
        <input class="edit-acc" value="${escapeHtml(r.account || '')}" placeholder="补上抖音号">
        <div class="label">物流单号</div>
        <input class="edit-track" value="${escapeHtml(r.tracking || '')}" placeholder="没有单号可留空">
        <button class="btn save-rec">保存这条</button>
      </div>`).join('') + (data.total > data.rows.length ? `<div class="hint">共 ${data.total} 条，先显示前 ${data.rows.length} 条</div>` : '')) || '没有结果';
    $('#searchOut').querySelectorAll('.save-rec').forEach((btn) => {
      btn.onclick = () => saveRecord(btn.closest('.edit-rec'));
    });
  }

  async function saveRecord(box) {
    const id = box.dataset.id;
    try {
      await api(`/api/admin/records/${id}`, {
        method: 'POST',
        body: JSON.stringify({
          account: box.querySelector('.edit-acc').value,
          tracking: box.querySelector('.edit-track').value,
        }),
      });
      toast('已保存');
    } catch (err) {
      toast(err.message);
    }
  }

  async function importFile() {
    const file = $('#impFile').files[0];
    if (!file) return toast('先选文件');
    const fd = new FormData();
    fd.append('file', file);
    fd.append('label', $('#impLabel').value.trim() || file.name);
    fd.append('kind', $('#impKind').value.trim());
    fd.append('description', $('#impDesc').value.trim());
    try {
      await api('/api/admin/import', { method: 'POST', body: fd });
      toast('导入完成');
      state.boot = await api('/api/bootstrap');
      renderAdmin();
    } catch (err) {
      toast(err.message);
    }
  }

  async function reimportSource() {
    try {
      toast('正在重新导入，请稍候');
      await api('/api/admin/reimport-source', { method: 'POST', body: '{}' });
      state.boot = await api('/api/bootstrap');
      toast('本地 PDF 已重新导入');
      renderAdmin();
    } catch (err) {
      toast(err.message);
    }
  }

  async function saveSettings() {
    const names = [...document.querySelectorAll('.set-contact-name')];
    const contacts = names.map((input) => {
      const i = input.dataset.i;
      return {
        name: input.value.trim(),
        douyinId: document.querySelector(`.set-contact-id[data-i="${i}"]`).value.trim(),
        url: document.querySelector(`.set-contact-url[data-i="${i}"]`).value.trim(),
      };
    });
    await api('/api/admin/settings', {
      method: 'POST',
      body: JSON.stringify({
        siteName: $('#setName').value.trim(),
        help: contacts.map((item) => item.name).filter(Boolean).join(' / '),
        queryHint: $('#setHint').value.trim(),
        contacts,
      }),
    });
    state.boot = await api('/api/bootstrap');
    renderContacts();
    toast('已保存');
  }

  function escapeHtml(value) {
    return String(value ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
  }

  document.addEventListener('click', (event) => {
    const goBtn = event.target.closest('[data-go]');
    if (goBtn) go(goBtn.dataset.go);
  });
  $('#btnQuery').onclick = query;
  $('#btnReg').onclick = () => go('reg');
  $('#accInput').addEventListener('keydown', (event) => { if (event.key === 'Enter') query(); });
  $('#btnLogout').onclick = async () => {
    await api('/api/admin/logout', { method: 'POST', body: '{}' });
    state.admin = false;
    go('home');
  };

  window.addEventListener('hashchange', routeHash);
  window.addEventListener('popstate', routeHash);
  boot().catch((err) => toast(err.message));
})();
