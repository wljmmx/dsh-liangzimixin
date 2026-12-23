/**
 * Quantum Messenger — Web GUI plugin (Client half).
 *
 * Renders a dedicated settings page (`settings.section`, nav entry
 * "量子密信 / Quantum Messenger") that talks to the Host QuantumBridge over
 * the generic Connection RPC channel. Live pairing is offered two ways:
 *  1. QR code: the Host renders the SDK's qrData into an inline SVG data URI
 *     (lib/qr.mjs); this page shows it and polls `status` until the phone
 *     confirms the bind.
 *  2. Manual: appId + appSecret, verified against the platform.
 * The page also shows connection state, exposes connect/disconnect, a quick
 * send box, and unbind. It never shadows the Agent tools (lib/tools.js) —
 * both entry points share the same bridge instance on the Host side.
 *
 * React comes from the browser module table (no duplicate install). This file
 * is plain ESM loaded by the Client module loader; no build step.
 */
window.__ModuleLoader__.load({
  id: 'dsh-liangzimixin',
  factory(require) {
    const React = require('react');
    const { useState, useEffect, useCallback, useRef } = React;
    const h = React.createElement;

    const CHANNEL = '/liangzimixin';
    const NAMESPACE = 'liangzimixin';

    // Runtime handles wired in apply(); shared with the React components below.
    let connection = null;
    let t = (key) => key;

    /* ------------------------------------------------ locale dictionaries */
    const zh = {
      'settings.title': '量子密信',
      'settings.subtitle': 'Quantum Secure Messaging 智能助理绑定与管理',
      'status.heading': '连接状态',
      'status.bound.yes': '已绑定',
      'status.bound.no': '未绑定',
      'status.connected.yes': '已连接',
      'status.connected.no': '未连接',
      'status.environment': '环境',
      'status.encryption': '加密模式',
      'status.account.appId': '账号',
      'status.account.agent': '助理',
      'status.account.quantumAccount': '量子账号',
      'status.account.imUserId': 'IM 用户',
      'status.none': '（无）',
      'action.refresh': '刷新状态',
      'action.connect': '连接',
      'action.disconnect': '断开',
      'action.unbind': '解绑',
      'bind.heading': '绑定智能助理',
      'bind.qr.title': '扫码绑定',
      'bind.qr.hint': '用量子密信 App 扫描二维码，确认后自动完成绑定。',
      'bind.qr.generate': '生成二维码',
      'bind.qr.cancel': '取消并关闭二维码',
      'bind.qr.copy': '复制文本码',
      'bind.qr.copied': '已复制',
      'bind.qr.waiting': '等待 App 扫码确认……（自动检测）',
      'bind.qr.expiresAt': '过期时间',
      'bind.manual.title': '使用 appId / appSecret 绑定',
      'bind.manual.appId': 'appId',
      'bind.manual.appSecret': 'appSecret',
      'bind.manual.submit': '验证并绑定',
      'bind.manual.busy': '验证中……',
      'bind.error.invalidSecret': '凭据验证失败，请检查 appId 与 appSecret 是否正确',
      'bind.error.noAppId': '请输入 appId',
      'bind.error.noSecret': '请输入 appSecret',
      'send.heading': '发送消息',
      'send.to': '目标（conversationId 或 senderId）',
      'send.to.placeholder': 'conversationId 或 senderId',
      'send.text': '内容',
      'send.text.placeholder': '要发送的文本',
      'send.submit': '发送',
      'send.busy': '发送中……',
      'send.error.noText': '发送内容不能为空',
      'send.error.noTarget': '需要提供 conversationId 或 senderId',
      'send.ok': '发送成功',
      'send.failed': '发送失败',
      'notice.unbound': '已解绑。',
      'notice.bound': '绑定成功。',
      'notice.error': '操作失败',
      'status.polling': '正在刷新状态……',
      'action.busy': '处理中……',
      'webhook.heading': '同构 Webhook（群聊机器人）',
      'webhook.subtitle': '官方平台把群内消息 POST 到下方「接收消息地址」；回复经你填写的「推送消息地址」按同一协议发出。',
      'webhook.enabled.label': '启用 Webhook 通道',
      'webhook.receive.title': '接收消息地址（把此地址给平台/群聊机器人做回调）',
      'webhook.receive.hint': '格式 https://{host}/im-external/v1/webhook/send?key=… —— {host} 已自动推断，可在下方覆盖。',
      'webhook.receive.copy': '复制接收地址',
      'webhook.receive.copied': '已复制',
      'webhook.receive.empty': '（Webhook 未启用或未生成 key，请先启用）',
      'webhook.host.label': '公开地址 host（publicUrl，可覆盖）',
      'webhook.host.detected': '当前解析',
      'webhook.host.placeholder': '如 https://bot.example.com 或 https://1.2.3.4:8443（留空自动推断）',
      'webhook.host.save': '保存 host',
      'webhook.key.label': '入站 key',
      'webhook.key.reveal': '显示',
      'webhook.key.regenerate': '重新生成 key',
      'webhook.push.title': '推送消息地址（pushUrl，官方建立机器人后获得）',
      'webhook.push.status.set': '已设置（key 已脱敏）',
      'webhook.push.status.unset': '未设置——请先在量子密信官方建立机器人，把获得的 webhook 推送地址粘贴到下面并保存。',
      'webhook.push.placeholder': '如 https://…/im-external/v1/webhook/send?key=…',
      'webhook.push.replace': '粘贴新的推送地址以覆盖（保存空内容将清除）：',
      'webhook.push.save': '保存推送地址',
      'webhook.push.test': '发送测试消息',
      'webhook.notice.local': '当前 host 为本地回环地址，公网平台无法直接回调：请填写公网可达的 publicUrl，或为 DSH 配置反向代理 / 端口映射。',
      'webhook.notice.regen': '已重新生成入站 key。请同步把新的接收消息地址配置到平台侧。',
      'webhook.notice.saved': '已保存。',
      'webhook.test.ok': '测试消息发送成功。',
      'webhook.test.fail': '测试发送失败：',
      'webhook.disabled': 'Webhook 通道已禁用，接收地址将不响应请求。',
      'webhook.copy.toast': '已复制接收地址',
      'webhook.bot.label': '机器人名称（群内 @ 此名才触发回复）',
      'webhook.bot.placeholder': '多个名字用逗号/顿号分隔；留空取绑定账号助理名',
      'webhook.bot.save': '保存名称',
      'webhook.bot.hint': '群消息文本含 @<此名> 才由该群独立会话处理并回复；未 @ 的消息只静默记录到该群历史。',
      'webhook.groups.title': '聊天群独立对话窗口',
      'webhook.groups.hint': '每个群一个独立 DSH 会话：保存该群消息，仅 @ 机器人名时回复。',
      'webhook.groups.empty': '（暂无群消息）——群第一条消息到达后此处自动出现对应会话。',
      'webhook.groups.refresh': '刷新',
      'webhook.groups.key': '群 ID',
      'webhook.groups.msg': '消息',
      'webhook.groups.last': '最近活跃',
      'webhook.groups.session': '会话',
      // PC 端屏幕/窗口监控 + 本地注入
      'sw.heading': 'PC 端群消息监控（本地注入）',
      'sw.running': '运行中',
      'sw.runningYes': '是',
      'sw.runningNo': '否',
      'sw.start': '启动',
      'sw.stop': '停止',
      'sw.capture': '抓取窗口',
      'sw.procName': '目标进程名',
      'sw.titleMatch': '窗口标题关键字',
      'sw.titleMatchPh': '如：工作群',
      'sw.injectEndpoint': '本地注入地址',
      'sw.injectUrl': 'POST /liangzimixin/internal/inject?key=<key>',
      'sw.injectKey': '注入 key',
      'sw.started': '窗口监控已启动',
      'sw.stopped': '窗口监控已停止',
      'sw.search': '群消息查找',
      'sw.searchPh': '关键字（消息文本或发送者）',
      'sw.groupKeyPh': '群 ID（可选）',
      'sw.doSearch': '查找',
      'sw.noResult': '没有匹配消息',
      'sw.backup': '群消息备份',
      'sw.backupCreate': '生成备份',
      'sw.backupDone': '备份已生成',
      'sw.restore': '恢复',
      'sw.restoreConfirm': '确认从备份恢复',
      'sw.restoreDone': '已从备份恢复',
      'sw.delete': '删除',
      'sw.deleteConfirm': '删除备份',
      'sw.auto': '自动启用监控',
      'sw.autoHint': '开启后 DSH 启动时自动开始监控量子密信窗口；可在任意时刻手动启动/停止',
      'sw.recordNon': '记录未@消息',
      'sw.recordNonHint': '开启后，未 @机器人 的普通聊天行也会静默记入该群历史，作为后续 @ 提问时的上下文',
      'webhook.groups.delete': '删除',
      'webhook.groups.deleteConfirm': '确认删除群 {name}？此操作不可撤销，将同时清除该群消息历史。',
      'webhook.groups.deleted': '群及其消息历史已删除。',
    };

    const en = {
      'settings.title': 'Quantum Messenger',
      'settings.subtitle': 'Quantum Secure Messaging assistant — bind, status and send',
      'status.heading': 'Connection',
      'status.bound.yes': 'Bound',
      'status.bound.no': 'Not bound',
      'status.connected.yes': 'Connected',
      'status.connected.no': 'Disconnected',
      'status.environment': 'Environment',
      'status.encryption': 'Encryption',
      'status.account.appId': 'Account',
      'status.account.agent': 'Assistant',
      'status.account.quantumAccount': 'Quantum account',
      'status.account.imUserId': 'IM user',
      'status.none': '(none)',
      'action.refresh': 'Refresh',
      'action.connect': 'Connect',
      'action.disconnect': 'Disconnect',
      'action.unbind': 'Unbind',
      'bind.heading': 'Bind assistant',
      'bind.qr.title': 'Scan to bind',
      'bind.qr.hint': 'Scan with the Quantum Messenger app and confirm to bind automatically.',
      'bind.qr.generate': 'Generate QR code',
      'bind.qr.cancel': 'Cancel and close',
      'bind.qr.copy': 'Copy text code',
      'bind.qr.copied': 'Copied',
      'bind.qr.waiting': 'Waiting for the app to confirm… (auto-detected)',
      'bind.qr.expiresAt': 'Expires at',
      'bind.manual.title': 'Bind with appId / appSecret',
      'bind.manual.appId': 'appId',
      'bind.manual.appSecret': 'appSecret',
      'bind.manual.submit': 'Verify and bind',
      'bind.manual.busy': 'Verifying…',
      'bind.error.invalidSecret': 'Credential verification failed. Check appId and appSecret.',
      'bind.error.noAppId': 'appId is required',
      'bind.error.noSecret': 'appSecret is required',
      'send.heading': 'Send message',
      'send.to': 'Target (conversationId or senderId)',
      'send.to.placeholder': 'conversationId or senderId',
      'send.text': 'Message',
      'send.text.placeholder': 'Text to send',
      'send.submit': 'Send',
      'send.busy': 'Sending…',
      'send.error.noText': 'Message must not be empty',
      'send.error.noTarget': 'Provide conversationId or senderId',
      'send.ok': 'Sent',
      'send.failed': 'Send failed',
      'notice.unbound': 'Unbound.',
      'notice.bound': 'Bound.',
      'notice.error': 'Operation failed',
      'status.polling': 'Refreshing…',
      'action.busy': 'Working…',
      'webhook.heading': 'Isomorphic Webhook (group bot)',
      'webhook.subtitle': 'The official platform POSTs group messages to the "Receive URL" below; replies go out through the "Push URL" you fill in, using the same protocol.',
      'webhook.enabled.label': 'Enable webhook channel',
      'webhook.receive.title': 'Receive URL (give this to the platform / group bot as callback)',
      'webhook.receive.hint': 'Format https://{host}/im-external/v1/webhook/send?key=… — {host} is auto-derived and can be overridden below.',
      'webhook.receive.copy': 'Copy receive URL',
      'webhook.receive.copied': 'Copied',
      'webhook.receive.empty': '(Webhook disabled or key not generated — enable it first)',
      'webhook.host.label': 'Public host (publicUrl, override)',
      'webhook.host.detected': 'Current',
      'webhook.host.placeholder': 'e.g. https://bot.example.com or https://1.2.3.4:8443 (empty = auto)',
      'webhook.host.save': 'Save host',
      'webhook.key.label': 'Inbound key',
      'webhook.key.reveal': 'Reveal',
      'webhook.key.regenerate': 'Regenerate key',
      'webhook.push.title': 'Push URL (obtained after creating the bot officially)',
      'webhook.push.status.set': 'Set (key masked)',
      'webhook.push.status.unset': 'Not set — create the bot on the official Quantum Messenger, paste the obtained webhook URL below and save.',
      'webhook.push.placeholder': 'e.g. https://…/im-external/v1/webhook/send?key=…',
      'webhook.push.replace': 'Paste a new push URL to replace (saving empty clears it):',
      'webhook.push.save': 'Save push URL',
      'webhook.push.test': 'Send test message',
      'webhook.notice.local': 'The current host is loopback; an internet platform cannot call it. Fill in an internet-reachable publicUrl or set up reverse proxy / port mapping for DSH.',
      'webhook.notice.regen': 'Inbound key regenerated. Update the receive URL on the platform side.',
      'webhook.notice.saved': 'Saved.',
      'webhook.test.ok': 'Test message sent.',
      'webhook.test.fail': 'Test send failed:',
      'webhook.disabled': 'Webhook channel is disabled; the receive URL will not respond.',
      'webhook.copy.toast': 'Receive URL copied',
      'webhook.bot.label': 'Bot name (group @<name> triggers a reply)',
      'webhook.bot.placeholder': 'Comma / J. separated aliases; empty = bound assistant name',
      'webhook.bot.save': 'Save name',
      'webhook.bot.hint': 'Group messages containing @<name> are handled and answered by that group\u2019s own session; non-@ messages are silently recorded to its history.',
      'webhook.groups.title': 'Per-group conversation windows',
      'webhook.groups.hint': 'Each group gets its own DSH session: it stores the group\u2019s messages and only replies when the bot is @\u2019d.',
      'webhook.groups.empty': '(No group traffic yet) — a session appears here as soon as a group posts its first message.',
      'webhook.groups.refresh': 'Refresh',
      'webhook.groups.key': 'Group ID',
      'webhook.groups.msg': 'Msg',
      'webhook.groups.last': 'Last seen',
      'webhook.groups.session': 'Session',
      // PC-client screen/watch + local inject
      'sw.heading': 'PC-client group monitoring (local inject)',
      'sw.running': 'Running',
      'sw.runningYes': 'Yes',
      'sw.runningNo': 'No',
      'sw.start': 'Start',
      'sw.stop': 'Stop',
      'sw.capture': 'Capture window',
      'sw.procName': 'Target process',
      'sw.titleMatch': 'Window title keyword',
      'sw.titleMatchPh': 'e.g. work-group',
      'sw.injectEndpoint': 'Local inject endpoint',
      'sw.injectUrl': 'POST /liangzimixin/internal/inject?key=<key>',
      'sw.injectKey': 'inject key',
      'sw.started': 'Window monitor started',
      'sw.stopped': 'Window monitor stopped',
      'sw.search': 'Search group messages',
      'sw.searchPh': 'Keyword (message text or sender)',
      'sw.groupKeyPh': 'Group ID (optional)',
      'sw.doSearch': 'Search',
      'sw.noResult': 'No matching messages',
      'sw.backup': 'Group message backup',
      'sw.backupCreate': 'Create backup',
      'sw.backupDone': 'Backup created',
      'sw.restore': 'Restore',
      'sw.restoreConfirm': 'Restore from backup',
      'sw.restoreDone': 'Restored from backup',
      'sw.delete': 'Delete',
      'sw.deleteConfirm': 'Delete backup',
      'sw.auto': 'Auto-start monitoring',
      'sw.autoHint': 'When enabled, DSH will automatically start watching the Quantum Messenger window on startup; you can still start/stop manually at any time',
      'sw.recordNon': 'Record un-@ messages',
      'sw.recordNonHint': 'When enabled, ordinary chat lines without @bot are also silently recorded into this group historical log, serving as context for later @ questions',
      'webhook.groups.delete': 'Delete',
      'webhook.groups.deleteConfirm': 'Delete group {name}? This cannot be undone and will also remove its message history.',
      'webhook.groups.deleted': 'Group and its message history deleted.',
    };

    /* ------------------------------------------------------- RPC plumbing */
    async function callRpc(endpoint, payload) {
      if (!connection || typeof connection.rpc?.call !== 'function') {
        return { ok: false, error: { code: 'no-connection', message: 'RPC unavailable' } };
      }
      try {
        return await connection.rpc.call(CHANNEL, endpoint, payload || {});
      } catch (err) {
        return { ok: false, error: { code: 'client-call', message: String(err?.message || err) } };
      }
    }

    /* ----------------------------------------------------- presentational */
    /** Base + separator only when a detail is available (no dangling "…: "). */
    const errorText = (base, res) => {
      const tail = res?.error?.message || res?.error?.code || '';
      return tail ? `${base}: ${tail}` : base;
    };

    const row = (children) => h('div', {
      style: {
        display: 'flex', alignItems: 'center', justifyContent: 'space-between',
        gap: 12, padding: '8px 0', borderBottom: '1px solid var(--dsw-alias-border-l1)',
      },
    }, children);

    const labelEl = (text) => h('span', {
      style: { color: 'var(--dsw-alias-label-secondary)', fontSize: 13 },
    }, text);

    function StatusDot({ good }) {
      return h('span', {
        'aria-hidden': true,
        style: {
          display: 'inline-block', width: 8, height: 8, borderRadius: '50%',
          marginRight: 6,
          background: good
            ? 'var(--dsw-alias-state-success-primary)'
            : 'var(--dsw-alias-state-warn-primary)',
        },
      });
    }

    const primaryBtn = (label, onClick, disabled, extra) => h('button', {
      type: 'button',
      onClick,
      disabled: disabled || false,
      style: Object.assign({
        padding: '6px 14px', borderRadius: 6, cursor: disabled ? 'default' : 'pointer',
        border: '1px solid var(--dsw-alias-brand-primary)',
        background: 'var(--dsw-alias-brand-primary)',
        color: 'var(--dsw-alias-bg-base)',
        fontWeight: 600, fontSize: 13,
        opacity: disabled ? 0.55 : 1,
      }, extra || {}),
    }, label);

    const ghostBtn = (label, onClick, disabled, tone) => h('button', {
      type: 'button',
      onClick,
      disabled: disabled || false,
      style: {
        padding: '6px 14px', borderRadius: 6, cursor: disabled ? 'default' : 'pointer',
        border: '1px solid var(--dsw-alias-border-l2)',
        background: 'transparent',
        color: tone === 'danger'
          ? 'var(--dsw-alias-state-error-primary)'
          : 'var(--dsw-alias-label-primary)',
        fontSize: 13, opacity: disabled ? 0.55 : 1,
      },
    }, label);

    const inputEl = (value, onChange, placeholder, type) => h('input', {
      type: type || 'text',
      value,
      placeholder,
      onChange: (e) => onChange(e.target.value),
      style: {
        width: '100%', boxSizing: 'border-box', padding: '8px 10px', borderRadius: 6,
        border: '1px solid var(--dsw-alias-border-l2)',
        background: 'var(--dsw-alias-bg-layer-1)',
        color: 'var(--dsw-alias-label-primary)',
        fontSize: 13, outline: 'none',
      },
    });

    function Notice({ kind, text }) {
      if (!text) return null;
      const color = kind === 'ok'
        ? 'var(--dsw-alias-state-success-primary)'
        : kind === 'warn'
          ? 'var(--dsw-alias-state-warn-primary)'
          : 'var(--dsw-alias-state-error-primary)';
      return h('div', { style: { color, fontSize: 13, margin: '10px 0' } }, text);
    }

    /* ------------------------------------------ isomorphic webhook (group-bot) */
    function WebhookCard() {
      const [wh, setWh] = useState(null);
      const [enabled, setEnabled] = useState(false);
      const [publicUrl, setPublicUrl] = useState('');
      const [pushUrl, setPushUrl] = useState('');
      const [botName, setBotName] = useState('');
      const [groups, setGroups] = useState(null); // null = not fetched yet
      const [notice, setNotice] = useState(null);
      const [busy, setBusy] = useState(null); // 'set' | 'regen' | 'test'
      const [revealKey, setRevealKey] = useState(false);
      const [copied, setCopied] = useState(false);

      const load = useCallback(async () => {
        const res = await callRpc('webhook.status');
        if (res.ok) {
          setWh(res.value);
          setEnabled(Boolean(res.value.enabled));
          if (res.value.publicUrl != null) setPublicUrl(res.value.publicUrl);
          if (res.value.botName != null) setBotName(res.value.botName);
        }
        const gres = await callRpc('webhook.groups');
        if (gres.ok) setGroups(gres.value.groups || []);
      }, []);

      useEffect(() => {
        load();
        const timer = setInterval(load, 8000);
        return () => clearInterval(timer);
      }, [load]);

      const card = {
        background: 'var(--dsw-alias-bg-layer-1)',
        border: '1px solid var(--dsw-alias-border-l1)',
        borderRadius: 10, padding: '16px 18px',
      };
      const heading = (text) => h('h3', { style: { margin: '0 0 10px', fontSize: 14, fontWeight: 600 } }, text);
      const busyAll = busy !== null;

      const doToggle = useCallback(async () => {
        const next = !enabled;
        setBusy('set');
        setNotice(null);
        const res = await callRpc('webhook.set', { enabled: next });
        setBusy(null);
        if (res.ok) {
          setEnabled(next);
          if (res.value?.status) setWh(res.value.status);
          setNotice({ kind: 'warn', text: next ? '' : t('webhook.disabled') });
        } else {
          setNotice({ kind: 'error', text: errorText(t('notice.error'), res) });
        }
      }, [enabled]);

      const doSaveHost = useCallback(async () => {
        setBusy('set');
        setNotice(null);
        const res = await callRpc('webhook.set', { publicUrl: publicUrl.trim() });
        setBusy(null);
        if (res.ok) {
          if (res.value?.status) setWh(res.value.status);
          setNotice({ kind: 'ok', text: t('webhook.notice.saved') });
        } else {
          setNotice({ kind: 'error', text: res.error?.message || errorText(t('notice.error'), res) });
        }
      }, [publicUrl]);

      const doSavePush = useCallback(async () => {
        setBusy('set');
        setNotice(null);
        const res = await callRpc('webhook.set', { pushUrl: pushUrl.trim() });
        setBusy(null);
        if (res.ok) {
          setPushUrl('');
          if (res.value?.status) setWh(res.value.status);
          setNotice({ kind: 'ok', text: t('webhook.notice.saved') });
        } else {
          setNotice({ kind: 'error', text: res.error?.message || errorText(t('notice.error'), res) });
        }
      }, [pushUrl]);

      const doSaveBot = useCallback(async () => {
        setBusy('set');
        setNotice(null);
        const res = await callRpc('webhook.set', { botName: botName.trim() });
        setBusy(null);
        if (res.ok) {
          if (res.value?.status) setWh(res.value.status);
          setNotice({ kind: 'ok', text: t('webhook.notice.saved') });
          load();
        } else {
          setNotice({ kind: 'error', text: res.error?.message || errorText(t('notice.error'), res) });
        }
      }, [botName, load]);

      const doTest = useCallback(async () => {
        setBusy('test');
        setNotice(null);
        const res = await callRpc('webhook.send', {
          text: '【DSH】量子密信 Webhook 出站通道测试 ✔',
          msgtype: 'markdown',
        });
        setBusy(null);
        if (res.ok) {
          setNotice({ kind: 'ok', text: t('webhook.test.ok') });
        } else {
          setNotice({ kind: 'error', text: `${t('webhook.test.fail')} ${res.error?.message || ''}` });
        }
      }, []);

      const doRegen = useCallback(async () => {
        if (!window.confirm(t('webhook.key.regenerate') + '?')) return;
        setBusy('regen');
        setNotice(null);
        const res = await callRpc('webhook.regenerate');
        setBusy(null);
        if (res.ok) {
          if (res.value?.status) setWh(res.value.status);
          setNotice({ kind: 'warn', text: t('webhook.notice.regen') });
        } else {
          setNotice({ kind: 'error', text: errorText(t('notice.error'), res) });
        }
      }, []);

      const doDeleteGroup = useCallback(async (groupKey, title) => {
        const name = title || String(groupKey);
        if (!window.confirm(t('webhook.groups.deleteConfirm').replace('{name}', name))) return;
        setBusy('delete-group');
        setNotice(null);
        const res = await callRpc('webhook.groupDelete', { groupKey });
        setBusy(null);
        if (res.ok) {
          setNotice({ kind: 'ok', text: t('webhook.groups.deleted') });
          load();
        } else {
          setNotice({ kind: 'error', text: errorText(t('notice.error'), res) });
        }
      }, [load]);

      const doCopyReceive = useCallback(async () => {
        if (!wh?.receiveUrl) return;
        try {
          await navigator.clipboard.writeText(String(wh.receiveUrl));
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        } catch { /* clipboard unavailable */ }
      }, [wh]);

      const keyShown = (wh?.receiveUrl || '').match(/[?&]key=([^&]+)/)?.[1] || wh?.keyMasked || '';
      const codeBlock = h('div', {
        style: {
          marginTop: 6, padding: '10px 12px', borderRadius: 6,
          background: 'var(--dsw-alias-bg-base, #00000022)',
          border: '1px solid var(--dsw-alias-border-l1)',
          fontFamily: 'monospace', fontSize: 12,
          wordBreak: 'break-all', lineHeight: 1.5, userSelect: 'all',
          color: 'var(--dsw-alias-label-primary)',
        },
      }, wh?.receiveUrl || t('webhook.receive.empty'));

      return h('div', { style: card },
        heading(t('webhook.heading')),

        // subtitle + enable toggle
        h('div', { style: { color: 'var(--dsw-alias-label-secondary)', fontSize: 12, marginBottom: 8 } },
          t('webhook.subtitle')),
        row([
          labelEl(t('webhook.enabled.label')),
          h('label', { style: { display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer' } },
            h('input', {
              type: 'checkbox',
              checked: enabled,
              disabled: busyAll,
              onChange: doToggle,
              style: { width: 16, height: 16, accentColor: 'var(--dsw-alias-brand-primary)' },
            }),
            h('span', null, h(StatusDot, { good: enabled }), enabled ? 'ON' : 'OFF'),
          ),
        ]),

        // loopback warning
        wh?.notice
          ? h(Notice, { kind: 'warn', text: wh.notice })
          : null,

        // receive URL (the address to hand to the platform)
        h('div', { style: { marginTop: 4 } },
          h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 } },
            labelEl(t('webhook.receive.title')),
            ghostBtn(copied ? t('webhook.receive.copied') : t('webhook.receive.copy'), doCopyReceive, !wh?.receiveUrl),
          ),
          h('div', { style: { color: 'var(--dsw-alias-label-secondary)', fontSize: 11, marginTop: 2 } },
            t('webhook.receive.hint')),
          codeBlock,
        ),

        // host override
        h('div', { style: { marginTop: 10, display: 'grid', gridTemplateColumns: '1fr', gap: 6 } },
          h('div', null,
            labelEl(`${t('webhook.host.label')}${wh?.host ? `  ·  ${t('webhook.host.detected')}: ${wh.host}` : ''}`),
            h('div', { style: { display: 'flex', gap: 8, marginTop: 4 } },
              inputEl(publicUrl, setPublicUrl, t('webhook.host.placeholder')),
              ghostBtn(t('webhook.host.save'), doSaveHost, busyAll),
            ),
          ),
        ),

        // bot name (@机器人名 触发开关)
        h('div', { style: { marginTop: 10, display: 'grid', gridTemplateColumns: '1fr', gap: 6 } },
          h('div', null,
            labelEl(t('webhook.bot.label')),
            h('div', { style: { display: 'flex', gap: 8, marginTop: 4 } },
              inputEl(botName, setBotName, t('webhook.bot.placeholder')),
              ghostBtn(t('webhook.bot.save'), doSaveBot, busyAll),
            ),
            h('div', { style: { color: 'var(--dsw-alias-label-secondary)', fontSize: 11, marginTop: 4 } },
              t('webhook.bot.hint'),
            ),
          ),
        ),

        // inbound key
        h('div', { style: { marginTop: 10, display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 } },
          h('code', { style: { fontSize: 12, wordBreak: 'break-all' } },
            `${t('webhook.key.label')}: ${revealKey ? keyShown : wh?.keyMasked || '—'}`),
          h('div', { style: { display: 'flex', gap: 8 } },
            ghostBtn(revealKey ? '🙈' : t('webhook.key.reveal'), () => setRevealKey((v) => !v), busyAll),
            ghostBtn(t('webhook.key.regenerate'), doRegen, busyAll),
          ),
        ),

        // outbound pushUrl
        h('div', { style: { marginTop: 14, borderTop: '1px solid var(--dsw-alias-border-l1)', paddingTop: 12 } },
          h('div', { style: { fontWeight: 600 } }, t('webhook.push.title')),
          h('div', {
            style: { color: wh?.pushUrlSet
              ? 'var(--dsw-alias-state-success-primary)'
              : 'var(--dsw-alias-state-warn-primary)', fontSize: 12, marginTop: 4 },
          }, wh?.pushUrlSet
            ? `${t('webhook.push.status.set')}：${wh.pushUrlMasked}`
            : t('webhook.push.status.unset')),
          h('div', { style: { color: 'var(--dsw-alias-label-secondary)', fontSize: 11, marginTop: 4 } },
            t('webhook.push.replace')),
          h('div', { style: { display: 'flex', gap: 8, marginTop: 4 } },
            inputEl(pushUrl, setPushUrl, t('webhook.push.placeholder')),
            ghostBtn(t('webhook.push.save'), doSavePush, busyAll),
          ),
          h('div', { style: { marginTop: 8, display: 'flex', alignItems: 'center', gap: 10 } },
            ghostBtn(t('webhook.push.test'), doTest, busyAll || !wh?.pushUrlSet),
            busy === 'test' ? h('span', { style: { color: 'var(--dsw-alias-label-secondary)' } }, t('action.busy')) : null,
          ),
        ),

        // per-group conversation windows
        h('div', { style: { marginTop: 14, borderTop: '1px solid var(--dsw-alias-border-l1)', paddingTop: 12 } },
          h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 } },
            h('div', { style: { fontWeight: 600 } }, t('webhook.groups.title')),
            ghostBtn(t('webhook.groups.refresh'), load, busyAll),
          ),
          h('div', { style: { color: 'var(--dsw-alias-label-secondary)', fontSize: 11, marginTop: 4, marginBottom: 6 } },
            t('webhook.groups.hint'),
          ),
          groups === null
            ? h('div', { style: { color: 'var(--dsw-alias-label-secondary)', fontSize: 12 } }, t('action.busy'))
            : groups.length === 0
              ? h('div', { style: { color: 'var(--dsw-alias-label-secondary)', fontSize: 12 } }, t('webhook.groups.empty'))
              : h('div', { style: { display: 'grid', gap: 6 } },
                  groups.map((g) => h('div', {
                    key: String(g.groupKey),
                    style: {
                      padding: '8px 10px', borderRadius: 6,
                      border: '1px solid var(--dsw-alias-border-l1)',
                      background: 'var(--dsw-alias-bg-base, #00000018)',
                      fontSize: 12,
                    },
                  }, [
                    h('div', { style: { fontWeight: 600 } }, g.title || String(g.groupKey)),
                    h('div', {
                      style: {
                        color: 'var(--dsw-alias-label-secondary)', marginTop: 2,
                        fontFamily: 'monospace', wordBreak: 'break-all',
                      },
                    },
                      `${t('webhook.groups.key')}: ${g.groupKey}   ${t('webhook.groups.session')}: ${g.sessionId}`),
                    h('div', {
                      style: { color: 'var(--dsw-alias-label-secondary)', marginTop: 2 },
                    },
                      `${t('webhook.groups.msg')}: ${g.messageCount ?? 0}   ${t('webhook.groups.last')}: ${g.lastMessageAt ? new Date(g.lastMessageAt).toLocaleString() : '—'}`),
                    h('div', { style: { display: 'flex', justifyContent: 'flex-end', marginTop: 4 } },
                      ghostBtn(t('webhook.groups.delete'), () => doDeleteGroup(g.groupKey, g.title), busyAll, 'danger')),
                  ])),
                ),
        ),

        h(Notice, { kind: notice?.kind, text: notice?.text }),
      );
    }

    /* ------------------------------------------------ settings page widget */
    function ScreenwatchCard() {
      const [sw, setSw] = useState(null);
      const [inj, setInj] = useState(null);
      const [procName, setProcName] = useState('');
      const [titleMatch, setTitleMatch] = useState('');
      const [q, setQ] = useState('');
      const [qGroup, setQGroup] = useState('');
      const [cap, setCap] = useState(null);
      const [search, setSearch] = useState(null);
      const [backups, setBackups] = useState(null);
      const [notice, setNotice] = useState(null);
      const [busy, setBusy] = useState(null);
      const [autoOn, setAutoOn] = useState(false);
      const [recordNonOn, setRecordNonOn] = useState(true);

      const load = useCallback(async () => {
        const r1 = await callRpc('screenwatch.status');
        if (r1.ok) {
          setSw(r1.value);
          setAutoOn(!!(r1.value?.runningCfg?.enabled ?? r1.value?.config?.enabled));
          setRecordNonOn(!!(r1.value?.runningCfg?.recordNonMention ?? r1.value?.config?.recordNonMention ?? true));
        }
        const r2 = await callRpc('inject.status');
        if (r2.ok) setInj(r2.value);
        const r3 = await callRpc('webhook.backup.list');
        if (r3.ok) setBackups(r3.value.backups || []);
      }, []);
      useEffect(() => {
        load();
        const timer = setInterval(load, 8000);
        return () => clearInterval(timer);
      }, [load]);

      const card = {
        background: 'var(--dsw-alias-bg-layer-1)',
        border: '1px solid var(--dsw-alias-border-l1)',
        borderRadius: 10, padding: '16px 18px',
      };
      const heading = (txt) => h('h3', { style: { margin: '0 0 10px', fontSize: 14, fontWeight: 600 } }, txt);
      const label = (txt) => h('div', { style: { fontSize: 12, marginBottom: 4, color: 'var(--dsw-alias-label-secondary)' } }, txt);
      const input = (val, set, ph) => h('input', {
        value: val, placeholder: ph || '',
        onChange: (e) => set(e.target.value),
        style: { width: '100%', boxSizing: 'border-box', padding: '6px 8px', borderRadius: 6,
          background: 'var(--dsw-alias-bg-layer-0)', color: 'var(--dsw-alias-fg)',
          border: '1px solid var(--dsw-alias-border-l1)', fontSize: 13 },
      });
      const btn = (txt, fn, dis, danger) => h('button', {
        type: 'button', onClick: fn, disabled: dis,
        style: { padding: '6px 12px', borderRadius: 6, cursor: dis ? 'default' : 'pointer',
          background: danger ? 'var(--dsw-alias-state-error-bg, #3a1d1d)' : 'var(--dsw-alias-bg-layer-2)',
          color: 'var(--dsw-alias-fg)', border: '1px solid var(--dsw-alias-border-l1)', fontSize: 13 },
      }, txt);
      const note = (r) => r && !r.ok ? errorText(t('notice.error'), r) : '';
      const setAny = async (k, p) => { const r = await callRpc(k, p); setNotice({ kind: r.ok ? 'ok' : 'error', text: r.ok ? '' : note(r) }); return r; };

      const doStart = useCallback(async () => {
        setBusy('start'); setNotice(null);
        const r = await callRpc('screenwatch.start', { procName, titleMatch });
        setBusy(null); if (r.ok) { setSw(r.value); setNotice({ kind: 'ok', text: t('sw.started') }); }
        else setNotice({ kind: 'error', text: note(r) });
      }, [procName, titleMatch]);
      const doStop = useCallback(async () => {
        setBusy('stop'); setNotice(null);
        const r = await callRpc('screenwatch.stop'); setBusy(null);
        if (r.ok) { setSw({ ...sw, running: false }); setNotice({ kind: 'ok', text: t('sw.stopped') }); }
        else setNotice({ kind: 'error', text: note(r) });
      }, [sw]);
      const doCapture = useCallback(async () => {
        setBusy('cap'); setNotice(null);
        const r = await callRpc('screenwatch.capture', { procName, titleMatch }); setBusy(null);
        if (r.ok) setCap(r.value); else setNotice({ kind: 'error', text: note(r) });
      }, [procName, titleMatch]);
      const doSearch = useCallback(async () => {
        setBusy('search'); setNotice(null);
        const r = await callRpc('webhook.groupSearch', { query: q, groupKey: qGroup, limit: 50 }); setBusy(null);
        if (r.ok) setSearch(r.value); else setNotice({ kind: 'error', text: note(r) });
      }, [q, qGroup]);
      const doBackup = useCallback(async () => {
        setBusy('backup'); setNotice(null);
        const r = await callRpc('webhook.backup.create'); setBusy(null);
        if (r.ok) { setNotice({ kind: 'ok', text: `${t('sw.backupDone')}: ${r.value.file}` }); load(); }
        else setNotice({ kind: 'error', text: note(r) });
      }, []); // eslint-disable-line react-hooks/exhaustive-deps
      const doRestore = useCallback(async (name) => {
        if (!window.confirm(`${t('sw.restoreConfirm')} ${name}？`)) return;
        setBusy('restore'); setNotice(null);
        const r = await callRpc('webhook.backup.restore', { name }); setBusy(null);
        setNotice({ kind: r.ok ? 'ok' : 'error', text: r.ok ? t('sw.restoreDone') : note(r) });
      }, []);
      const doDeleteBackup = useCallback(async (name) => {
        if (!window.confirm(`${t('sw.deleteConfirm')} ${name}？`)) return;
        setBusy('del'); setNotice(null);
        const r = await callRpc('webhook.backup.delete', { name }); setBusy(null);
        if (r.ok) load(); else setNotice({ kind: 'error', text: note(r) });
      }, []); // eslint-disable-line react-hooks/exhaustive-deps

      const doSetAuto = useCallback(async (e) => {
        const next = e.target.checked;
        setBusy('auto'); setNotice(null);
        const r = await callRpc('screenwatch.setAuto', { enabled: next });
        setBusy(null);
        if (r.ok) setAutoOn(next);
        else setNotice({ kind: 'error', text: note(r) });
      }, []);

      const doSetRecordNon = useCallback(async (e) => {
        const next = e.target.checked;
        setBusy('recordNon'); setNotice(null);
        const r = await callRpc('screenwatch.setRecordNonMention', { enabled: next });
        setBusy(null);
        if (r.ok) setRecordNonOn(next);
        else setNotice({ kind: 'error', text: note(r) });
      }, []);

      return h('div', { style: card },
        heading(t('sw.heading')),
        h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' } },
          h('span', { style: { color: 'var(--dsw-alias-label-secondary)' } },
            `${t('sw.running')}: ${sw?.running ? t('sw.runningYes') : t('sw.runningNo')}`),
          btn(t('sw.start'), doStart, busy !== null),
          btn(t('sw.stop'), doStop, busy !== null || !sw?.running),
          btn(t('sw.capture'), doCapture, busy !== null || sw?.running),
          h('label', { style: { display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer' } },
            h('input', {
              type: 'checkbox',
              checked: autoOn,
              disabled: busy !== null,
              onChange: doSetAuto,
              style: { width: 16, height: 16, accentColor: 'var(--dsw-alias-brand-primary)' },
            }),
            h('span', null, t('sw.auto')),
          ),
          h('label', { style: { display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer' } },
            h('input', {
              type: 'checkbox',
              checked: recordNonOn,
              disabled: busy !== null,
              onChange: doSetRecordNon,
              style: { width: 16, height: 16, accentColor: 'var(--dsw-alias-brand-primary)' },
            }),
            h('span', null, t('sw.recordNon')),
          ),
        ),
        h('div', { style: { fontSize: 11, color: 'var(--dsw-alias-label-secondary)', marginTop: 4 } },
          t('sw.autoHint')),
        h('div', { style: { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8, marginTop: 8 } },
          h('div', null, label(t('sw.procName')), input(procName, setProcName, 'QuantumMessenger.exe')),
          h('div', null, label(t('sw.titleMatch')), input(titleMatch, setTitleMatch, t('sw.titleMatchPh'))),
        ),
        inj ? h('div', { style: { marginTop: 10, fontSize: 12, color: 'var(--dsw-alias-label-secondary)', wordBreak: 'break-all' } },
          `${t('sw.injectEndpoint')}: ${t('sw.injectUrl')}${inj.key ? `  ${t('sw.injectKey')}: ${inj.key}` : ''}`)
          : null,
        sw?.lastError ? h('div', { style: { marginTop: 6, fontSize: 12, color: 'var(--dsw-alias-state-warn-primary)' } }, `⚠ ${sw.lastError}`) : null,
        sw?.stats ? h('div', { style: { marginTop: 6, fontSize: 12, color: 'var(--dsw-alias-label-secondary)' } },
          `captures=${sw.stats.captures} injected=${sw.stats.injected} silent=${sw.stats.silent} lastRun=${sw.lastRunAt || '-'}`) : null,

        // search
        h('hr', { style: { border: 'none', borderTop: '1px solid var(--dsw-alias-border-l1)', margin: '16px 0' } }),
        h('div', { style: { fontWeight: 600, marginBottom: 6 } }, t('sw.search')),
        h('div', { style: { display: 'flex', gap: 8 } },
          h('div', { style: { flex: 2 } }, input(q, setQ, t('sw.searchPh'))),
          h('div', { style: { flex: 1 } }, input(qGroup, setQGroup, t('sw.groupKeyPh'))),
          btn(t('sw.doSearch'), doSearch, busy !== null),
        ),
        search ? h('div', { style: { marginTop: 8, maxHeight: 220, overflow: 'auto', fontSize: 12 } },
          search.count === 0 ? h('div', { style: { color: 'var(--dsw-alias-label-secondary)' } }, t('sw.noResult'))
            : search.results.map((m, i) => h('div', { key: i, style: { padding: '4px 0', borderBottom: '1px solid var(--dsw-alias-border-l1)' } },
              `${m.t.slice(0, 19)} [${m.groupName || m.groupKey}] ${m.senderId}${m.mention ? ' @' : ''}: ${m.text}`)))
          : null,

        // backup
        h('hr', { style: { border: 'none', borderTop: '1px solid var(--dsw-alias-border-l1)', margin: '16px 0' } }),
        h('div', { style: { display: 'flex', gap: 8, alignItems: 'center' } },
          h('div', { style: { fontWeight: 600, flex: 1 } }, t('sw.backup')),
          btn(t('sw.backupCreate'), doBackup, busy !== null),
        ),
        backups && backups.length
          ? h('div', { style: { marginTop: 8, fontSize: 12 } }, backups.map((b) => h('div', { key: b.name, style: { display: 'flex', gap: 8, alignItems: 'center', padding: '3px 0' } },
              h('span', { style: { flex: 1, wordBreak: 'break-all' } }, `${b.name} (${b.messages} msgs)`),
              btn(t('sw.restore'), () => doRestore(b.name), busy !== null),
              btn(t('sw.delete'), () => doDeleteBackup(b.name), busy !== null, true))))
          : null,

        h(Notice, { kind: notice?.kind, text: notice?.text }),
      );
    }

    function Section() {
      const [status, setStatus] = useState(null);
      const [notice, setNotice] = useState(null); // {kind, text}
      const [qr, setQr] = useState(null);
      const [appId, setAppId] = useState('');
      const [appSecret, setAppSecret] = useState('');
      const [target, setTarget] = useState('');
      const [text, setText] = useState('');
      const [copyLabel, setCopyLabel] = useState(t('bind.qr.copy'));
      const [busyKind, setBusyKind] = useState(null); // 'qr' | 'manual' | 'connect' | 'send' | 'unbind' | 'refresh'
      const refreshTimer = useRef(null);
      const qrTimer = useRef(null);

      const refresh = useCallback(async () => {
        const res = await callRpc('status');
        if (res.ok) setStatus(res.value);
      }, []);

      const doRefresh = useCallback(async () => {
        setNotice(null);
        setBusyKind('refresh');
        await refresh();
        setBusyKind(null);
      }, [refresh]);

      // Busy hint shown next to the status-card actions while an action runs.
      const busyHint = busyKind === 'refresh' || busyKind === 'connect'
        || busyKind === 'disconnect' || busyKind === 'unbind'
        ? h('span', { style: { color: 'var(--dsw-alias-label-secondary)' } },
            busyKind === 'refresh' ? t('status.polling') : t('action.busy'))
        : null;

      // initial load + a light status poll while the QR bind is pending
      useEffect(() => {
        refresh();
        refreshTimer.current = setInterval(refresh, 8000);
        return () => {
          clearInterval(refreshTimer.current);
          clearInterval(qrTimer.current);
        };
      }, [refresh]);

      // while a QR bind is pending, poll until bound flips
      useEffect(() => {
        if (!qr) {
          clearInterval(qrTimer.current);
          if (status && status.bound) setQr(null);
          return;
        }
        qrTimer.current = setInterval(async () => {
          const res = await callRpc('status');
          if (res.ok && res.value.bound) {
            setQr(null);
            setNotice({ kind: 'ok', text: t('notice.bound') });
            setStatus(res.value);
          }
        }, 1500);
        return () => clearInterval(qrTimer.current);
      }, [qr, status]); // eslint-disable-line react-hooks/exhaustive-deps

      const doGenerateQr = useCallback(async () => {
        setBusyKind('qr');
        setNotice(null);
        const res = await callRpc('bind.qr.start');
        setBusyKind(null);
        if (res.ok) {
          setQr(res.value);
        } else {
          setNotice({ kind: 'error', text: errorText(t('notice.error'), res) });
        }
      }, []);

      const doCancelQr = useCallback(async () => {
        const id = qr?.qrCodeId;
        if (id) await callRpc('bind.qr.cancel', { qrCodeId: id });
        setQr(null);
      }, [qr]);

      const doManualBind = useCallback(async () => {
        if (!appId.trim()) { setNotice({ kind: 'error', text: t('bind.error.noAppId') }); return; }
        if (!appSecret.trim()) { setNotice({ kind: 'error', text: t('bind.error.noSecret') }); return; }
        setBusyKind('manual');
        setNotice(null);
        const res = await callRpc('bind.manual', { appId: appId.trim(), appSecret: appSecret.trim() });
        setBusyKind(null);
        if (res.ok) {
          setNotice({ kind: 'ok', text: t('notice.bound') });
          refresh();
        } else {
          setNotice({ kind: 'error', text: res.error?.code === 'verify-failed'
            ? t('bind.error.invalidSecret')
            : errorText(t('notice.error'), res) });
        }
      }, [appId, appSecret, refresh]);

      const doToggleConnect = useCallback(async () => {
        const nextConnected = !status?.connected;
        setBusyKind(nextConnected ? 'connect' : 'disconnect');
        setNotice(null);
        const res = await callRpc(nextConnected ? 'connect' : 'disconnect');
        setBusyKind(null);
        if (res.ok) {
          if (res.value.status) setStatus(res.value.status);
        } else {
          setNotice({ kind: 'error', text: errorText(t('notice.error'), res) });
        }
      }, [status]);

      const doSend = useCallback(async () => {
        if (!text.trim()) { setNotice({ kind: 'error', text: t('send.error.noText') }); return; }
        if (!target.trim()) { setNotice({ kind: 'error', text: t('send.error.noTarget') }); return; }
        setBusyKind('send');
        setNotice(null);
        const payload = { text: text.trim() };
        const v = target.trim();
        payload[/(^|[/.,])\d+$/.test(v) || /^\d+$/.test(v) ? 'senderId' : 'conversationId'] = v;
        const res = await callRpc('send', payload);
        setBusyKind(null);
        if (res.ok && res.value?.sent) {
          setNotice({ kind: 'ok', text: t('send.ok') });
        } else {
          setNotice({ kind: 'error', text: errorText(t('send.failed'), res) });
        }
      }, [target, text]);

      const doUnbind = useCallback(async () => {
        if (!window.confirm(t('action.unbind') + '?')) return;
        setBusyKind('unbind');
        setNotice(null);
        const res = await callRpc('unbind');
        setBusyKind(null);
        if (res.ok) {
          setNotice({ kind: 'ok', text: t('notice.unbound') });
          setAppId('');
          setAppSecret('');
          setText('');
          setTarget('');
          if (res.value?.status) setStatus(res.value.status);
          else setStatus({ ...(status || {}), bound: false });
        } else {
          setNotice({ kind: 'error', text: errorText(t('notice.error'), res) });
        }
      }, [status]);

      const doCopy = useCallback(async () => {
        if (!qr?.qrData) return;
        try {
          await navigator.clipboard.writeText(String(qr.qrData));
          setCopyLabel(t('bind.qr.copied'));
        } catch { /* clipboard unavailable; still show the code text below */ }
      }, [qr, copyLabel]); // eslint-disable-line react-hooks/exhaustive-deps

      const bound = Boolean(status?.bound);
      const connected = Boolean(status?.connected);
      const account = status?.account || {};

      const container = {
        display: 'flex', flexDirection: 'column', gap: 20,
        padding: '4px 2px', color: 'var(--dsw-alias-label-primary)',
        fontFamily: 'var(--dsw-font-family, inherit)', fontSize: 13,
      };
      const card = {
        background: 'var(--dsw-alias-bg-layer-1)',
        border: '1px solid var(--dsw-alias-border-l1)',
        borderRadius: 10, padding: '16px 18px',
      };
      const heading = (text) => h('h3', { style: { margin: '0 0 10px', fontSize: 14, fontWeight: 600 } }, text);

      return h('div', { style: container },
        h('p', {
          style: { margin: 0, color: 'var(--dsw-alias-label-secondary)', fontSize: 12 },
        }, t('settings.subtitle')),

        h('div', { style: card },
          heading(t('status.heading')),
          row([labelEl(t('status.bound.yes')), h('span', null, h(StatusDot, { good: bound }), bound ? t('status.bound.yes') : t('status.bound.no'))]),
          row([labelEl(t('status.connected.yes')), h('span', null, h(StatusDot, { good: connected }), connected ? t('status.connected.yes') : t('status.connected.no'))]),
          row([labelEl(t('status.environment')), h('span', null, status?.environment || t('status.none'))]),
          row([labelEl(t('status.encryption')), h('span', null, status?.encryptionMode || t('status.none'))]),
          row([labelEl(t('status.account.appId')), h('code', { style: { fontSize: 12 } }, account.appId || t('status.none'))]),
          row([labelEl(t('status.account.agent')), h('span', null, account.agentName || t('status.none'))]),
          row([labelEl(t('status.account.quantumAccount')), h('span', null, account.quantumAccount || t('status.none'))]),
          h('div', { style: { display: 'flex', gap: 8, marginTop: 12, flexWrap: 'wrap', alignItems: 'center' } },
            ghostBtn(t('action.refresh'), doRefresh, busyKind !== null),
            bound
              ? h(React.Fragment, null,
                  connected
                    ? ghostBtn(t('action.disconnect'), doToggleConnect, busyKind !== null)
                    : ghostBtn(t('action.connect'), doToggleConnect, busyKind !== null),
                  ghostBtn(t('action.unbind'), doUnbind, busyKind !== null, 'danger'))
              : null,
            busyHint,
          ),
        ),

        bound
          ? h('div', { style: card },
              heading(t('send.heading')),
              h('div', { style: { display: 'grid', gridTemplateColumns: '1fr', gap: 8 } },
                h('div', null, labelEl(t('send.to')), inputEl(target, setTarget, t('send.to.placeholder'))),
                h('div', null, labelEl(t('send.text')), inputEl(text, setText, t('send.text.placeholder'))),
              ),
              h('div', { style: { marginTop: 10, display: 'flex', alignItems: 'center', gap: 10 } },
                primaryBtn(t('send.submit'), doSend, busyKind !== null),
                busyKind === 'send' ? h('span', { style: { color: 'var(--dsw-alias-label-secondary)' } }, t('send.busy')) : null,
              ),
            )
          : h('div', { style: card },
              heading(t('bind.heading')),

              // QR flow
              h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
                h('div', { style: { fontWeight: 600 } }, t('bind.qr.title')),
                h('div', { style: { color: 'var(--dsw-alias-label-secondary)' } }, t('bind.qr.hint')),
              ),
              h('div', { style: { margin: '10px 0', display: 'flex', gap: 8, alignItems: 'center' } },
                qr
                  ? h(React.Fragment, null,
                      h('button', { type: 'button', onClick: doCancelQr, className: 'qmx-btn' }, t('bind.qr.cancel')),
                      h('button', { type: 'button', onClick: doCopy, className: 'qmx-btn' }, copyLabel),
                    )
                  : primaryBtn(t('bind.qr.generate'), doGenerateQr, busyKind !== null),
                (busyKind === 'qr' || qr) ? h('span', { style: { color: 'var(--dsw-alias-label-secondary)' } }, t('bind.qr.waiting')) : null,
              ),
              qr
                ? h('div', {
                    style: {
                      display: 'inline-block', padding: 12,
                      background: '#ffffff', borderRadius: 10,
                      border: '1px solid var(--dsw-alias-border-l1)',
                    },
                  },
                    h('img', {
                      src: qr.qrSvg,
                      alt: 'QR',
                      width: 220, height: 220,
                      style: { display: 'block', imageRendering: 'pixelated' },
                    }),
                    h('div', {
                      style: {
                        maxWidth: 220, wordBreak: 'break-all', fontSize: 11,
                        color: 'var(--dsw-alias-label-secondary)', marginTop: 8,
                        fontFamily: 'monospace',
                      },
                    }, String(qr.qrData || '')),
                    qr.expiresAt
                      ? h('div', { style: { fontSize: 11, color: 'var(--dsw-alias-state-warn-primary)', marginTop: 4 } },
                          `${t('bind.qr.expiresAt')}: ${new Date(qr.expiresAt).toLocaleString()}`)
                      : null,
                  )
                : null,

              // manual flow
              h('hr', { style: { border: 'none', borderTop: '1px solid var(--dsw-alias-border-l1)', margin: '16px 0' } }),
              h('div', { style: { fontWeight: 600, marginBottom: 8 } }, t('bind.manual.title')),
              h('div', { style: { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 } },
                h('div', null, labelEl(t('bind.manual.appId')), inputEl(appId, setAppId, 'appId')),
                h('div', null, labelEl(t('bind.manual.appSecret')), inputEl(appSecret, setAppSecret, 'appSecret', 'password')),
              ),
              h('div', { style: { marginTop: 10, display: 'flex', alignItems: 'center', gap: 10 } },
                primaryBtn(t('bind.manual.submit'), doManualBind, busyKind !== null),
                busyKind === 'manual' ? h('span', { style: { color: 'var(--dsw-alias-label-secondary)' } }, t('bind.manual.busy')) : null,
              ),
            ),

        h(WebhookCard, null),

        h(ScreenwatchCard, null),

        h(Notice, { kind: notice?.kind, text: notice?.text }),
      );
    }

    /**
     * Plugin detail page host. Renders the full management UI on the bundle's
     * own page (between its description and its rows, `view: 'page'`). The
     * `summary` one-liner state is left to the host's defaults.
     */
    function PluginConfigHost({ view, ...props }) {
      if (view !== 'page') return null;
      return h(Section, props);
    }

    /* -------------------------------------------------------------- apply */
    function apply(rawContext) {
      const ctx = rawContext;
      connection = ctx.connection || null;

      ctx.effect(() => ctx.locale.register(NAMESPACE, { zh, en }), `${NAMESPACE}: locale dictionaries`);
      t = ctx.locale.bind(NAMESPACE);

      // Dedicated settings-page nav entry (设置 → 量子密信).
      ctx.slots.inject('settings.section', () => ctx.slots.register({
        name: 'settings.section',
        id: 'liangzimixin',
        order: 90,
        label: () => t('settings.title'),
      }, Section));

      // Plugin detail page: make the bundle's own page show the full bind /
      // status / send UI, keyed by this bundle's package name.
      ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
        name: 'plugins.bundle.config',
        key: 'dsh-liangzimixin',
        locale: NAMESPACE,
      }, PluginConfigHost));
    }

    return {
      inject: ['slots', 'connection', 'locale'],
      apply,
    };
  },
});
