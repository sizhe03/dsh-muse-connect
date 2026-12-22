// DSH Web settings card for the Muse model provider. Polls the authenticated local
// setup route; it returns only safe bridge/account status, never keys or cookies.
window.__ModuleLoader__.load({
  id: 'dsh-muse-connect',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const id = 'dsh-muse-connect';
    const zh = {
      title: 'Muse（个人版）', subtitle: '本地桥与账号', refresh: '刷新状态', start: '启动桥', stop: '停止桥', login: '打开登录窗口', relogin: '重新登录', working: '处理中…', loading: '正在读取状态…',
      bridge: '本地桥', accounts: '账号', signin: '登录', models: '模型', selected: '当前模型', versions: '版本', mismatch: '插件与桥版本不一致', key: '密钥保护', dpapi: 'DPAPI（仅当前 Windows 用户）', plain: '明文或环境变量', running: '运行中', stopped: '未运行', unhealthy: '进程存在但尚未健康', none: '未登录', waiting: '等待在隔离 Chrome 中登录 muse.ai…', lastOk: '最近一次登录已导入', lastFail: '最近一次登录未完成', loginHint: '点击后在本机打开隔离 Chrome；登录成功后自动导入账号并关闭浏览器。', backendMissing: '未配置桥目录，请先运行 bridge install。', catalogError: '模型目录读取失败',
      remove: '移除', confirmRemove: '确认移除', cancel: '取消', enable: '启用', disable: '停用', test: '检测', testing: '检测中…', checked: '额度读取时间', stale: '未能更新额度，已有数据仅供参考', updated: '额度已更新', testOk: '最近检测通过', testFail: '最近检测未通过', accountHealthy: '正常', accountReady: '已导入', accountError: '异常', accountDisabled: '已停用', used: '使用次数', weeklyUsed: '周额度已用', reset: '重置', extraQuota: '额外额度', extraUsed: '已用', left: '剩余', neverExpires: '从不过期', logs: '最近桥日志', noLogs: '暂无日志',
      errors: { local: '请通过本机回环地址打开 DSH。', auth: '请重新打开本机 DSH Web 后再试。', invalid: '请求无效。', busy: '登录窗口已打开，请先完成当前登录。', busy_account: '账号正忙（可能正在执行任务或检测），请稍后重试。', unavailable: '当前环境不支持打开登录窗口。', bridge_offline: '桥未运行，请先启动桥。', not_found: '账号已不存在，请刷新状态。', status: '读取设置失败，请检查本机 DSH 与桥状态。', action: '操作失败，请查看桥日志后重试。' },
    };
    const en = {
      title: 'Muse (Personal)', subtitle: 'Local bridge and account', refresh: 'Refresh', start: 'Start bridge', stop: 'Stop bridge', login: 'Open sign-in', relogin: 'Sign in again', working: 'Working…', loading: 'Reading status…',
      bridge: 'Local bridge', accounts: 'Account', signin: 'Sign-in', models: 'Models', selected: 'Selected model', versions: 'Versions', mismatch: 'Plugin and bridge versions differ', key: 'Key protection', dpapi: 'DPAPI (current Windows user)', plain: 'Plaintext or environment', running: 'Running', stopped: 'Stopped', unhealthy: 'Process alive but not healthy', none: 'Not signed in', waiting: 'Waiting for sign-in in isolated Chrome…', lastOk: 'Last sign-in imported', lastFail: 'Last sign-in did not finish', loginHint: 'Opens isolated Chrome on this PC; after sign-in the account is imported and the browser closes.', backendMissing: 'Bridge directory is not configured. Run bridge install first.', catalogError: 'Could not read model catalog',
      checked: 'Quota checked', stale: 'Quota unavailable. Previous values may be out of date.', updated: 'Quota updated', remove: 'Remove', confirmRemove: 'Confirm remove', cancel: 'Cancel', enable: 'Enable', disable: 'Disable', test: 'Test', testing: 'Testing…', testOk: 'Last test passed', testFail: 'Last test failed', accountHealthy: 'Healthy', accountReady: 'Imported', accountError: 'Error', accountDisabled: 'Disabled', used: 'Uses', weeklyUsed: 'Weekly used', reset: 'Resets', extraQuota: 'Extra quota', extraUsed: 'Used', left: 'Left', neverExpires: 'Never expires', logs: 'Recent bridge log', noLogs: 'No log yet',
      errors: { local: 'Open DSH through a local loopback address.', auth: 'Reopen this local DSH Web session.', invalid: 'Invalid request.', busy: 'A sign-in window is already open.', busy_account: 'The account is busy with a task or test. Try again shortly.', unavailable: 'Sign-in window is not available here.', bridge_offline: 'The bridge is not running. Start it first.', not_found: 'The account no longer exists. Refresh the card.', status: 'Could not read settings. Check local DSH and the bridge.', action: 'Action failed. Check the bridge log and retry.' },
    };
    function Icon() {
      return h('svg', { width: 18, height: 18, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
        h('circle', { cx: 12, cy: 12, r: 9 }), h('circle', { cx: 12, cy: 12, r: 3.2 }), h('path', { d: 'M12 3v3M12 18v3M3 12h3M18 12h3' }));
    }
    function apply(ctx) {
      const locale = ctx.get('locale');
      const copy = () => /^zh/i.test(locale?.getSnapshot?.()?.active || 'en') ? zh : en;
      function Card() {
        const [t, setT] = React.useState(copy);
        const [state, setState] = React.useState(null);
        const [error, setError] = React.useState('');
        const [busy, setBusy] = React.useState('');
        const [busyId, setBusyId] = React.useState('');
        const [confirmId, setConfirmId] = React.useState('');
        const mounted = React.useRef(true);
        const polling = React.useRef(null);
        const acting = React.useRef(false);
        const load = async () => {
          if (acting.current || polling.current) return;
          const ac = new AbortController();
          polling.current = ac;
          const { signal } = ac;
          try {
            const res = await fetch('/plugins/dsh-muse-connect/setup', { credentials: 'same-origin', cache: 'no-store', signal });
            const value = await res.json().catch(() => ({ error: 'status' }));
            if (!res.ok || value.error) { if (mounted.current && !signal?.aborted) setError(value.error || 'status'); return; }
            if (mounted.current && !signal?.aborted) { setState(value); setError(prev => prev === 'status' ? '' : prev); }
          } catch { if (mounted.current && !signal?.aborted) setError('status'); }
          finally { if (polling.current === ac) polling.current = null; }
        };
        React.useEffect(() => {
          mounted.current = true;
          load();
          const timer = setInterval(load, 2500);
          return () => { mounted.current = false; polling.current?.abort(); polling.current = null; clearInterval(timer); };
        }, []);
        React.useEffect(() => locale?.subscribe?.(() => setT(copy())), []);
        async function act(action, extra = {}) {
          if (acting.current) return;
          acting.current = true;
          polling.current?.abort();
          polling.current = null;
          if (action === 'test-account') setState(prev => prev && ({ ...prev, lastTest: null }));
          setBusy(action); setBusyId(extra.id || ''); setError('');
          try {
            const res = await fetch('/plugins/dsh-muse-connect/setup', { method: 'POST', credentials: 'same-origin', cache: 'no-store', headers: { 'content-type': 'application/json', 'x-muse-setup': '1' }, body: JSON.stringify({ action, ...extra }) });
            const value = await res.json().catch(() => ({ error: 'action' }));
            if (!res.ok || value.error) setError(value.error || 'action'); else if (mounted.current) { setState(value); if (action === 'remove-account') setConfirmId(''); }
          } catch { if (mounted.current) setError('action'); }
          finally { acting.current = false; if (mounted.current) { setBusy(''); setBusyId(''); } }
        }
        const colors = { border: '1px solid rgba(127,127,127,.28)', radius: 12, muted: 'rgba(127,127,127,.95)' };
        const btn = (primary, disabled) => ({ padding: '7px 14px', borderRadius: 9, border: primary ? '1px solid transparent' : colors.border, background: primary ? '#2563eb' : 'transparent', color: primary ? '#fff' : 'inherit', opacity: disabled ? .45 : 1, cursor: disabled ? 'default' : 'pointer', fontSize: 13, fontWeight: 500 });
        const row = (label, value, color) => h('div', { style: { display: 'flex', gap: 12, alignItems: 'baseline', fontSize: 13, lineHeight: 1.55 } }, h('span', { style: { width: 92, flex: '0 0 auto', color: colors.muted } }, label), h('span', { style: { color: color || 'inherit', wordBreak: 'break-word' } }, value));
        const b = state?.bridge;
        const running = Boolean(b?.healthy);
        const accounts = b?.accounts == null ? 0 : b.accounts;
        const enabledAccounts = state?.accountsEnabled == null ? accounts : state.accountsEnabled;
        const statusText = running ? `${t.running} · HTTP ${b.httpStatus}` : b?.running ? t.unhealthy : t.stopped;
        const statusColor = running ? '#1a9b62' : b?.running ? '#b7791f' : 'inherit';
        const login = state?.login;
        const loginText = login?.running ? t.waiting : login?.last ? (login.last.ok ? t.lastOk : t.lastFail) : (accounts > 0 ? t.accountReady : t.none);
        const loginColor = login?.running ? '#b7791f' : login?.last?.ok || (!login?.last && accounts > 0) ? '#1a9b62' : 'inherit';
        return h('section', { style: { border: colors.border, borderRadius: colors.radius, padding: '18px 20px', display: 'grid', gap: 12, maxWidth: 760, color: 'inherit', fontSize: 14 } },
          h('div', { style: { display: 'flex', alignItems: 'center', gap: 10 } }, h(Icon), h('div', null, h('div', { style: { fontWeight: 650, fontSize: 16 } }, t.title), h('div', { style: { color: colors.muted, fontSize: 12, marginTop: 2 } }, `${t.subtitle}${state?.version ? ' · v' + state.version : ''}`))),
          !state ? h('div', { style: { color: colors.muted, fontSize: 13 } }, t.loading) : h(React.Fragment, null,
            row(t.bridge, statusText, statusColor),
            state.versions ? row(t.versions, [
              (t === zh ? '插件 ' : 'Plugin ') + state.versions.plugin,
              (t === zh ? '已安装桥 ' : 'Installed bridge ') + (state.versions.installed || '?'),
              state.versions.bridge && 'muse2api ' + state.versions.bridge,
            ].filter(Boolean).join(' · '), state.versions.match == null ? colors.muted : state.versions.match ? '#1a9b62' : '#c43c3c') : null,
            state.versions?.match === false ? h('div', { role: 'alert', style: { color: '#c43c3c', fontSize: 12 } }, t.mismatch + ' · node run.mjs bridge check-upgrade') : null,
            state.toolTransport ? row(t === zh ? '工具调用方式' : 'Tool transport',
              state.toolTransport === 'structured' ? (t === zh ? '结构化兼容模式' : 'Structured compatibility mode')
                : (t === zh ? 'Muse 设备节点' : 'Muse device node')) : null,
            row(t.accounts, !running ? '—' : accounts > 0 ? `${enabledAccounts}${t === zh ? ' 个已启用' : ' enabled'}` : t.none),
            row(t.selected, !running ? '—' : state.selectedModel || (accounts > 0 ? (state.catalogError ? t.catalogError : '—') : t.none)),
            state.models?.length ? row(t.models, state.models.join(', ')) : null,
            row(t.key, state.keyProtected ? t.dpapi : t.plain, state.keyProtected ? '#1a9b62' : '#b7791f'),
            row(t.signin, running ? loginText : '—', running ? loginColor : 'inherit'),
            h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 2 } },
              h('button', { type: 'button', style: btn(false, Boolean(busy)), disabled: Boolean(busy), onClick: () => act('refresh') }, busy === 'refresh' ? t.working : t.refresh),
              b?.running ? h('button', { type: 'button', style: btn(false, Boolean(busy)), disabled: Boolean(busy), onClick: () => act('stop') }, busy === 'stop' ? t.working : t.stop) : h('button', { type: 'button', style: btn(true, Boolean(busy)), disabled: Boolean(busy), onClick: () => act('start') }, busy === 'start' ? t.working : t.start),
              h('button', { type: 'button', style: btn(true, Boolean(busy) || !state.loginSupported || !running || Boolean(login?.running)), disabled: Boolean(busy) || !state.loginSupported || !running || Boolean(login?.running), onClick: () => act('login') }, busy === 'login' ? t.working : (accounts > 0 ? t.relogin : t.login)),
            ),
            h('div', { style: { color: colors.muted, fontSize: 12, lineHeight: 1.55 } }, state.loginSupported ? t.loginHint : t.backendMissing),
            state.accounts?.length ? h('div', { style: { borderTop: colors.border, paddingTop: 12, display: 'grid', gap: 8 } },
              h('div', { style: { fontWeight: 600, fontSize: 13 } }, `${t.accounts} (${state.accounts.length})`),
              ...state.accounts.map(a => {
                const healthy = a.enabled && a.ok !== false;
                const dotColor = !a.enabled ? '#8a8f98' : a.ok === false ? '#c43c3c' : '#1a9b62';
                const label = !a.enabled ? t.accountDisabled : a.ok === false ? t.accountError : a.ok === true ? t.accountHealthy : t.accountReady;
                const confirming = confirmId === a.id;
                const danger = { ...btn(false, Boolean(busy)), border: '1px solid rgba(196,60,60,.45)', color: '#c43c3c' };
                const q = a.quota;
                const cn = t === zh;
                const usage = r => [
                  new Date(r.at * 1000).toLocaleString(),
                  cn ? ({completed:'完成', interrupted:'中断', cancelled:'取消', failed:'失败'}[r.status] || '未知') : r.status,
                  r.duration_ms != null ? (r.duration_ms / 1000).toFixed(1) + ' s' : null,
                  r.tool_requests != null ? (cn ? '工具请求 ' : 'Tool requests ') + r.tool_requests : null,
                  r.tool_acks != null ? (cn ? '网关确认 ' : 'Acknowledged ') + r.tool_acks : null,
                  r.tool_errors ? (cn ? '拒绝或报错 ' : 'Denied or failed ') + r.tool_errors : null,
                  r.input_chars != null ? (cn ? '输入字符 ' : 'Input chars ') + r.input_chars : null,
                  r.images ? (cn ? '图片 ' : 'Images ') + r.images : null,
                  r.output_bytes != null ? (cn ? '流式输出 ' : 'Stream ') + r.output_bytes + ' B' : null,
                  r.input_tokens != null ? (cn ? '输入词元 ' : 'Input tokens ') + r.input_tokens : null,
                  r.output_tokens != null ? (cn ? '输出词元 ' : 'Output tokens ') + r.output_tokens : null,
                  r.total_tokens != null ? (cn ? '总词元 ' : 'Tokens ') + r.total_tokens : null,
                  r.credits_used != null ? (cn ? '消耗额度 ' : 'Credits ') + r.credits_used : (cn ? '单次扣费未提供' : 'Charge unavailable'),
                ].filter(Boolean).join(' · ');
                const quotaLine1 = q ? [q.plan, q.weeklyUsedPct != null ? `${t.weeklyUsed} ${q.weeklyUsedPct}%` : null, q.weeklyReset ? `${t.reset} ${q.weeklyReset}` : null].filter(Boolean).join(' · ') : '';
                const quotaLine2 = q ? [q.extraUsedPct != null || q.extraLeft ? t.extraQuota : null, q.extraUsedPct != null ? `${t.extraUsed} ${q.extraUsedPct}%` : null, q.extraLeft ? `${t.left} ${q.extraLeft}` : null, q.extraExpires === 'never' ? t.neverExpires : null].filter(Boolean).join(' · ') : '';
                return h('div', { key: a.id, style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, fontSize: 13 } },
                  h('div', { style: { display: 'flex', flexDirection: 'column', gap: 4, minWidth: 0 } },
                    h('div', { style: { display: 'flex', alignItems: 'baseline', gap: 8, flexWrap: 'wrap' } },
                      h('span', { style: { width: 8, height: 8, borderRadius: 8, background: dotColor, display: 'inline-block' } }),
                      h('span', { style: { fontWeight: 550 } }, a.label),
                      h('span', { style: { color: healthy ? '#1a9b62' : '#c43c3c', fontSize: 12 } }, label),
                      h('span', { style: { color: colors.muted, fontSize: 12 } }, `${t.used} ${a.useCount}`),
                    ),
                    a.recentTurns?.length ? h('details', { style: { color: colors.muted, fontSize: 12, paddingLeft: 16, lineHeight: 1.65 } },
                      h('summary', { style: { cursor: 'pointer' } }, (cn ? '最近回合 ' : 'Recent turns ') + a.recentTurns.length),
                      ...a.recentTurns.map((r, i) => h('div', { key: i }, usage(r)))) : null,
                    q?.weeklyDelta != null ? h('div', { style: { color: colors.muted, fontSize: 12, paddingLeft: 16 } },
                      cn ? '两次检测间周用量增加 ' + q.weeklyDelta + ' 个百分点' : 'Weekly usage since last check +' + q.weeklyDelta + ' pp') : null,
                    quotaLine1 ? h('div', { style: { color: colors.muted, fontSize: 12, lineHeight: 1.5, paddingLeft: 16 } }, quotaLine1) : null,
                    q?.checkedAt ? h('div', { style: { color: colors.muted, fontSize: 12, paddingLeft: 16 } }, t.checked + ' ' + new Date(q.checkedAt * 1000).toLocaleString()) : null,
                    quotaLine2 ? h('div', { style: { color: colors.muted, fontSize: 12, lineHeight: 1.5, paddingLeft: 16 } }, quotaLine2) : null,
                  ),
                  confirming ? h('div', { style: { display: 'flex', gap: 6 } },
                    h('button', { type: 'button', style: danger, disabled: Boolean(busy), onClick: () => act('remove-account', { id: a.id }) }, busy === 'remove-account' ? t.working : t.confirmRemove),
                    h('button', { type: 'button', style: btn(false, Boolean(busy)), disabled: Boolean(busy), onClick: () => setConfirmId('') }, t.cancel),
                  ) : h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap', justifyContent: 'flex-end' } },
                    h('button', { type: 'button', style: btn(false, Boolean(busy)), disabled: Boolean(busy), onClick: () => act('test-account', { id: a.id }) }, busy === 'test-account' && busyId === a.id ? t.testing : t.test),
                    h('button', { type: 'button', style: btn(false, Boolean(busy)), disabled: Boolean(busy), onClick: () => act('set-account-enabled', { id: a.id, enabled: !a.enabled }) }, busy === 'set-account-enabled' && busyId === a.id ? t.working : (a.enabled ? t.disable : t.enable)),
                    h('button', { type: 'button', style: danger, disabled: Boolean(busy), onClick: () => setConfirmId(a.id) }, t.remove),
                  ),
                );
              }),
            ) : null,
            running && state.lastTest && state.accounts?.some(a => a.id === state.lastTest.id) ? h('div', { role: 'status', style: { fontSize: 12, lineHeight: 1.5, color: !state.lastTest.ok ? '#c43c3c' : state.lastTest.quotaUpdated === false ? '#b7791f' : '#1a9b62' } }, `${state.lastTest.ok ? t.testOk : t.testFail} · ${state.accounts?.find(a => a.id === state.lastTest.id)?.label || state.lastTest.id} · ${state.lastTest.ok && typeof state.lastTest.quotaUpdated === 'boolean' ? (state.lastTest.quotaUpdated ? t.updated : t.stale) : state.lastTest.message}`) : null,
            h('details', { style: { borderTop: colors.border, paddingTop: 10 } },
              h('summary', { style: { cursor: 'pointer', color: colors.muted, fontSize: 13, userSelect: 'none' } }, t.logs),
              h('pre', { style: { margin: '8px 0 0', padding: 10, maxHeight: 180, overflow: 'auto', borderRadius: 8, background: 'rgba(127,127,127,.08)', fontSize: 11, lineHeight: 1.5, whiteSpace: 'pre-wrap', wordBreak: 'break-word' } }, state.logs?.tail || t.noLogs),
            ),
            error ? h('div', { role: 'alert', style: { color: '#c43c3c', fontSize: 13 } }, t.errors[error] || t.errors.action) : null,
          ),
        );
      }
      const registrations = [
        ['settings.section', { id, order: 37, label: () => 'Muse Connect' }, Card],
        ['settings.section.icon', { id, order: 37 }, Icon],
        ['plugins.bundle.config', { key: id }, Card],
      ];
      for (const [name, options, component] of registrations) ctx.slots.inject(name, () => ctx.slots.register({ name, ...options }, component));
    }
    return { inject: ['slots', 'locale'], apply };
  },
});
