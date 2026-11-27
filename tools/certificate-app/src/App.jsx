import React, { useEffect, useMemo, useRef, useState } from 'react';
import { copyText, invoke, on } from './lib/ipc.js';
import { tMessage, useT } from './lib/i18n.js';
import { applyTheme, useSystemTheme } from './lib/theme.js';
import Card from './ui/Card.jsx';
import HoverButton from './ui/HoverButton.jsx';
import Icon from './ui/Icon.jsx';
import Spinner from './ui/Spinner.jsx';
import Toggle from './ui/Toggle.jsx';

const STAGES = ['prepare', 'login', 'author', 'distributor', 'write'];
const RULES = [
  ['length', 'rule.length'],
  ['upper', 'rule.upper'],
  ['lower', 'rule.lower'],
  ['digit', 'rule.digit'],
  ['charset', 'rule.charset'],
  ['noTrailingEquals', 'rule.trailing'],
];
const DEFAULT_MAX_DUIDS = 50;
const MAX_NAME_BYTES = 64;
const utf8 = new TextEncoder();
const DUID_RE = /^[A-Za-z0-9#.\-:=]+$/;

// Like duid::normalize in Rust (which checks again when issuing)
function normalizeDuid(text) {
  const value = String(text || '')
    .trim()
    .replace(/^["']+|["']+$/g, '')
    .toUpperCase();
  return value && DUID_RE.test(value) ? value : null;
}

let nextRowId = 1;
function newRow(value = '') {
  return { id: nextRowId++, value };
}

function commonName(subject) {
  const match = /^CN=(.*)$/.exec(subject || '');
  return match && !match[1].includes('=') ? match[1] : subject || '';
}

function Notice({ kind, icon, children }) {
  return (
    <div className={kind ? `notice notice-${kind}` : 'notice'}>
      {icon ? <Icon name={icon} size={16} /> : null}
      <div className="selectable">{children}</div>
    </div>
  );
}

function FolderFacts({ info, newAuthor }) {
  const t = useT();
  if (!info) return null;
  const facts = [];
  const notices = [];
  if (!info.exists) facts.push(t('folder.missing'));
  if (info.author) {
    facts.push(
      info.author.expired
        ? t('folder.author_expired', { date: info.author.notAfter })
        : t('folder.author', { subject: commonName(info.author.subject), date: info.author.notAfter }),
    );
  } else if (info.authorP12) {
    facts.push(t('folder.author_p12_only'));
  }
  if (info.distributor) {
    facts.push(
      info.distributor.expired
        ? t('folder.distributor_expired', { date: info.distributor.notAfter })
        : t('folder.distributor', { date: info.distributor.notAfter }),
    );
    if (info.distributor.duids.length) facts.push(t('folder.tvs', { duids: info.distributor.duids.join(', ') }));
  }
  if (!info.authorP12) notices.push(['warn', t('folder.new_author', { folder: info.folder })]);
  else if (newAuthor) notices.push(['warn', t('folder.new_author_requested')]);
  if (info.tvsUnknown) notices.push(['warn', t('folder.tvs_unknown')]);
  if (info.distributorCrtUnreadable) notices.push(['warn', t('folder.crt_unreadable')]);
  else if (info.duidsNeedPassword) notices.push([null, t('folder.duids_from_p12')]);
  return (
    <>
      {facts.length ? (
        <div className="folder-facts selectable">
          {facts.map((fact) => (
            <div key={fact}>{fact}</div>
          ))}
        </div>
      ) : null}
      {notices.map(([kind, text]) => (
        <Notice key={text} kind={kind} icon={kind ? 'warning' : 'dot'}>
          {text}
        </Notice>
      ))}
    </>
  );
}

function Stages({ run }) {
  const t = useT();
  const shown = STAGES.filter((stage) => !(stage === 'author' && run.keepAuthor));
  return (
    <ol className="stages">
      {shown.map((stage) => {
        const seen = run.seen.includes(stage);
        let state = 'pending';
        if (run.state === 'running' && run.stage === stage) state = 'current';
        else if (seen && (run.state === 'done' || run.stage !== stage)) state = 'done';
        else if (seen) state = 'failed';
        return (
          <li key={stage} className="stage" data-state={state}>
            {state === 'current' ? <Spinner size={14} /> : null}
            {state === 'done' ? <Icon name="check" size={14} /> : null}
            {t(`stage.${stage}`)}
          </li>
        );
      })}
    </ol>
  );
}

export default function App() {
  const t = useT();
  const theme = useSystemTheme();
  useEffect(() => applyTheme(theme), [theme]);

  const [info, setInfo] = useState(null);
  const [loaded, setLoaded] = useState(false);
  const [folder, setFolder] = useState('');
  const [folderInfo, setFolderInfo] = useState(null);
  const [folderChecking, setFolderChecking] = useState(false);
  const [inspectNonce, setInspectNonce] = useState(0);
  const [rows, setRows] = useState(() => [newRow()]);
  const [ip, setIp] = useState('');
  const [reading, setReading] = useState(false);
  const [readResult, setReadResult] = useState(null);
  const [newAuthor, setNewAuthor] = useState(false);
  const [authorName, setAuthorName] = useState('Jellyfin');
  const [password, setPassword] = useState('');
  const [repeat, setRepeat] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [rules, setRules] = useState(null);
  const [insecure, setInsecure] = useState(false);
  const [run, setRun] = useState({ state: 'idle', seen: [], notes: [] });
  const [copied, setCopied] = useState(false);
  const logRef = useRef(null);

  useEffect(() => {
    Promise.all([invoke('app_info').catch(() => null), invoke('settings_get').catch(() => ({}))]).then(
      ([appInfo, settings]) => {
        setInfo(appInfo);
        if (settings && settings.lastFolder) setFolder(settings.lastFolder);
        if (settings && settings.authorName) setAuthorName(settings.authorName);
        else if (appInfo) setAuthorName(appInfo.defaultAuthorName);
        setInsecure(Boolean(settings && settings.insecure));
        setLoaded(true);
      },
    );
    const frame = requestAnimationFrame(() => invoke('app_ready').catch(() => {}));
    return () => cancelAnimationFrame(frame);
  }, []);

  useEffect(() => {
    const offs = [
      on('issue:stage', (stage) =>
        setRun((r) => (r.state === 'running' ? { ...r, stage, seen: r.seen.includes(stage) ? r.seen : [...r.seen, stage] } : r)),
      ),
      on('issue:note', (note) => setRun((r) => (r.state === 'running' ? { ...r, notes: [...r.notes, note] } : r))),
      on('issue:login-url', (url) => setRun((r) => (r.state === 'running' ? { ...r, loginUrl: url } : r))),
    ];
    return () => offs.forEach((off) => off());
  }, []);

  useEffect(() => {
    if (logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight;
  }, [run.notes.length]);

  // What is in the folder (the network share may be slow: debounced, in Rust off the UI thread)
  useEffect(() => {
    const path = folder.trim();
    if (!path) {
      setFolderInfo(null);
      setFolderChecking(false);
      return undefined;
    }
    let alive = true;
    setFolderChecking(true);
    const timer = setTimeout(() => {
      invoke('inspect_folder', { path })
        .then(
          (value) => alive && setFolderInfo(value),
          () => alive && setFolderInfo(null),
        )
        .finally(() => alive && setFolderChecking(false));
    }, 350);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [folder, inspectNonce]);

  useEffect(() => {
    let alive = true;
    invoke('password_rules', { password }).then(
      (value) => alive && setRules(value),
      () => {},
    );
    return () => {
      alive = false;
    };
  }, [password]);

  const running = run.state === 'running';
  const authorExists = Boolean(folderInfo && folderInfo.authorP12);
  const creatingAuthor = !authorExists || newAuthor;
  const kept = (folderInfo && folderInfo.distributor && folderInfo.distributor.duids) || [];
  const maxDuids = (info && info.maxDuids) || DEFAULT_MAX_DUIDS;

  const duidState = useMemo(() => {
    const seen = new Set(kept.map((duid) => duid.toUpperCase()));
    const fresh = [];
    const rowsState = rows.map((row) => {
      if (!row.value.trim()) return { ...row, status: 'empty' };
      const value = normalizeDuid(row.value);
      if (!value) return { ...row, status: 'invalid' };
      if (seen.has(value)) return { ...row, status: 'duplicate', normalized: value };
      seen.add(value);
      fresh.push(value);
      return { ...row, status: 'ok', normalized: value };
    });
    return { rows: rowsState, fresh, total: seen.size, invalid: rowsState.some((row) => row.status === 'invalid') };
  }, [rows, kept]);

  const allRules = Boolean(rules) && RULES.every(([key]) => rules[key]);
  const passwordOk = creatingAuthor ? allRules && repeat === password : password.length > 0;
  const maxNameBytes = (info && info.maxAuthorNameBytes) || MAX_NAME_BYTES;
  const nameBytes = utf8.encode(authorName.trim()).length;
  const nameOk = !creatingAuthor || (nameBytes > 0 && nameBytes <= maxNameBytes && !/[\u0000-\u001f\u007f-\u009f]/.test(authorName));
  const tvsOk = duidState.total > 0 || Boolean(folderInfo && folderInfo.duidsNeedPassword);

  let blocker = null;
  if (!folder.trim()) blocker = t('action.need_folder');
  else if (duidState.invalid) blocker = t('action.fix_tv');
  else if (!tvsOk) blocker = t('action.need_tv');
  else if (!password) blocker = t('action.need_password');
  else if (creatingAuthor && !allRules) blocker = tMessage({ code: 'password.rules' });
  else if (creatingAuthor && repeat !== password) blocker = t('cert.mismatch');
  else if (!nameOk) blocker = tMessage({ code: 'name.invalid' });
  const canIssue = loaded && !running && !folderChecking && !blocker;

  const saveSettings = (lastFolder) =>
    invoke('settings_set', { settings: { lastFolder, authorName: authorName.trim(), insecure } }).catch(() => {});

  const browse = () => {
    invoke('pick_folder', { title: t('folder.dialog'), current: folder.trim() || null }).then(
      (path) => {
        if (path) {
          setFolder(path);
          saveSettings(path);
        }
      },
      () => {},
    );
  };

  const setRow = (id, value) => setRows((list) => list.map((row) => (row.id === id ? { ...row, value } : row)));
  const removeRow = (id) =>
    setRows((list) => {
      const rest = list.filter((row) => row.id !== id);
      return rest.length ? rest : [newRow()];
    });
  const addRow = (value = '') => setRows((list) => [...list, newRow(value)]);

  const readDuid = () => {
    if (reading || running) return;
    setReading(true);
    setReadResult(null);
    invoke('read_duid', { ip: ip.trim() })
      .then(
        (duid) => {
          setRows((list) => {
            if (list.some((row) => normalizeDuid(row.value) === duid)) return list;
            const empty = list.find((row) => !row.value.trim());
            return empty ? list.map((row) => (row.id === empty.id ? { ...row, value: duid } : row)) : [...list, newRow(duid)];
          });
          setReadResult({ duid });
        },
        (error) => setReadResult({ error }),
      )
      .finally(() => setReading(false));
  };

  const issue = () => {
    if (!canIssue) return;
    const request = {
      folder: folder.trim(),
      duids: duidState.fresh,
      authorName: authorName.trim(),
      newAuthor: authorExists && newAuthor,
      password,
      passwordRepeat: creatingAuthor ? repeat : null,
      insecure,
    };
    saveSettings(request.folder);
    setCopied(false);
    setRun({ state: 'running', stage: 'prepare', seen: ['prepare'], notes: [], keepAuthor: !creatingAuthor });
    invoke('issue', { request }).then(
      (summary) => {
        setRun((r) => ({ ...r, state: 'done', summary, loginUrl: null }));
        setPassword('');
        setRepeat('');
        setRows([newRow()]);
        setNewAuthor(false);
        setInspectNonce((n) => n + 1);
      },
      (error) =>
        setRun((r) => ({ ...r, state: error.code === 'cancelled' ? 'cancelled' : 'failed', error, loginUrl: null })),
    );
  };

  const cancel = () => invoke('cancel_issue').catch(() => {});
  const openLogin = () => invoke('open_login_url', { url: run.loginUrl }).catch(() => {});
  const copyLogin = () =>
    copyText(run.loginUrl).then((ok) => {
      setCopied(ok);
      if (ok) setTimeout(() => setCopied(false), 2000);
    });

  const summary = run.summary;
  const nasFiles = (
    (summary && summary.nasFiles) ||
    (info && info.nasFiles) || ['author.p12', 'distributor.p12', 'distributor.crt', 'device-profile.xml', 'passwords.env']
  ).join(', ');
  const minutes = (info && info.loginMinutes) || 5;

  return (
    <div className="app">
      <header className="appbar">
        <div className="appbar-title">
          <span>{t('app.title')}</span>
          {info ? <span className="appbar-version">{info.version}</span> : null}
        </div>
        <div className="appbar-subtitle">{t('app.subtitle')}</div>
      </header>

      <main className="content">
        <div className="column">
          <Card title={t('folder.title')}>
            <div className="row">
              <input
                type="text"
                value={folder}
                placeholder={t('folder.placeholder')}
                spellCheck={false}
                disabled={running}
                aria-label={t('folder.title')}
                onChange={(event) => setFolder(event.target.value)}
                onBlur={() => folder.trim() && saveSettings(folder.trim())}
              />
              <HoverButton icon="folder" onClick={browse} disabled={running}>
                {t('folder.browse')}
              </HoverButton>
            </div>
            <div className="hint">{t('folder.hint')}</div>
            {folderChecking ? (
              <div className="row hint">
                <Spinner size={14} /> {t('folder.checking')}
              </div>
            ) : (
              <FolderFacts info={folderInfo} newAuthor={newAuthor} />
            )}
          </Card>

          <Card title={t('tvs.title')} count={duidState.total || null}>
            {kept.length ? (
              <div className="field">
                <div className="field-label">{t('tvs.kept')}</div>
                <div className="chips">
                  {kept.map((duid) => (
                    <span key={duid} className="chip selectable">
                      <Icon name="tv" size={13} /> {duid}
                    </span>
                  ))}
                </div>
              </div>
            ) : null}
            <div className="field">
              <div className="field-label">{t('tvs.label')}</div>
              {duidState.rows.map((row) => (
                <div key={row.id} className="field">
                  <div className="row duid-row">
                    <input
                      type="text"
                      value={row.value}
                      placeholder={t('tvs.placeholder')}
                      spellCheck={false}
                      disabled={running}
                      aria-label={t('tvs.placeholder')}
                      aria-invalid={row.status === 'invalid'}
                      onChange={(event) => setRow(row.id, event.target.value)}
                    />
                    <HoverButton icon="close" variant="ghost" title={t('tvs.remove')} onClick={() => removeRow(row.id)} disabled={running} />
                  </div>
                  {row.status === 'invalid' ? (
                    <div className="field-error">{tMessage({ code: 'duid.invalid', params: { value: row.value.trim() } })}</div>
                  ) : null}
                  {row.status === 'duplicate' ? <div className="hint">{t('tvs.duplicate')}</div> : null}
                </div>
              ))}
              <div className="row">
                <HoverButton icon="plus" onClick={() => addRow()} disabled={running}>
                  {t('tvs.add')}
                </HoverButton>
              </div>
              {duidState.total > maxDuids ? (
                <Notice kind="error" icon="warning">
                  {tMessage({ code: 'duid.too_many', params: { count: duidState.total, max: maxDuids } })}
                </Notice>
              ) : duidState.total ? (
                <div className="hint">{t('tvs.count', { count: duidState.total, max: maxDuids })}</div>
              ) : null}
            </div>

            <div className="field">
              <div className="field-label">{t('tvs.ip_label')}</div>
              <div className="row">
                <input
                  type="text"
                  value={ip}
                  placeholder={t('tvs.ip_placeholder')}
                  spellCheck={false}
                  disabled={running || reading}
                  aria-label={t('tvs.ip_label')}
                  onChange={(event) => setIp(event.target.value)}
                  onKeyDown={(event) => event.key === 'Enter' && readDuid()}
                />
                <HoverButton icon="refresh" onClick={readDuid} disabled={running || reading || !ip.trim()}>
                  {t('tvs.read')}
                </HoverButton>
                {reading ? <Spinner size={16} /> : null}
              </div>
              {readResult && readResult.duid ? (
                <Notice kind="ok" icon="check">
                  {t('tvs.read_ok', { duid: readResult.duid })}
                </Notice>
              ) : null}
              {readResult && readResult.error ? (
                <Notice kind="error" icon="warning">
                  {tMessage(readResult.error)}
                </Notice>
              ) : null}
              <div className="hint">{t('tvs.ip_hint')}</div>
              <div className="hint">{t('tvs.nas_hint')}</div>
            </div>
          </Card>

          <Card title={t('cert.title')}>
            {authorExists ? (
              <Toggle value={newAuthor} onChange={setNewAuthor} disabled={running} label={t('cert.new_author')} hint={t('cert.new_author_hint')} />
            ) : null}
            {creatingAuthor ? (
              <label className="field">
                <span className="field-label">{t('cert.name')}</span>
                <input
                  type="text"
                  value={authorName}
                  disabled={running}
                  aria-invalid={!nameOk}
                  onChange={(event) => setAuthorName(event.target.value)}
                />
              </label>
            ) : null}
            <label className="field">
              <span className="field-label">{creatingAuthor ? t('cert.password_new') : t('cert.password_existing')}</span>
              <div className="row">
                <input
                  type={showPassword ? 'text' : 'password'}
                  value={password}
                  autoComplete="new-password"
                  spellCheck={false}
                  disabled={running}
                  onChange={(event) => setPassword(event.target.value)}
                />
                <HoverButton
                  icon={showPassword ? 'eye-off' : 'eye'}
                  variant="ghost"
                  title={showPassword ? t('cert.hide') : t('cert.show')}
                  onClick={() => setShowPassword((value) => !value)}
                />
              </div>
            </label>
            {creatingAuthor ? (
              <>
                <ul className="rules">
                  {RULES.map(([key, label]) => {
                    const ok = Boolean(rules && rules[key]);
                    return (
                      <li key={key} className="rule" data-ok={ok ? 'true' : 'false'}>
                        <Icon name={ok ? 'check' : 'dot'} size={14} />
                        {t(label)}
                      </li>
                    );
                  })}
                </ul>
                <label className="field">
                  <span className="field-label">{t('cert.repeat')}</span>
                  <input
                    type={showPassword ? 'text' : 'password'}
                    value={repeat}
                    autoComplete="new-password"
                    spellCheck={false}
                    disabled={running}
                    aria-invalid={Boolean(repeat) && repeat !== password}
                    onChange={(event) => setRepeat(event.target.value)}
                  />
                </label>
                {repeat && repeat !== password ? <div className="field-error">{t('cert.mismatch')}</div> : null}
              </>
            ) : null}
            <div className="hint">{t('cert.password_note')}</div>
            <details className="advanced">
              <summary>{t('cert.advanced')}</summary>
              <Toggle value={insecure} onChange={setInsecure} disabled={running} label={t('cert.insecure')} hint={t('cert.insecure_hint')} />
            </details>
          </Card>

          <div className="actions">
            <HoverButton variant="primary" onClick={issue} disabled={!canIssue}>
              {t('action.issue')}
            </HoverButton>
            {running ? (
              <HoverButton icon="close" onClick={cancel}>
                {t('action.cancel')}
              </HoverButton>
            ) : null}
            {!running && blocker && loaded ? <span className="actions-why">{blocker}</span> : null}
          </div>

          {run.state !== 'idle' ? (
            <Card title={t('progress.title')}>
              <Stages run={run} />
              {running && run.stage === 'login' && run.loginUrl ? (
                <div className="field">
                  <div className="hint">{t('login.wait', { minutes })}</div>
                  <div className="login-url">
                    <div className="login-url-text selectable" title={run.loginUrl}>
                      {run.loginUrl}
                    </div>
                    <HoverButton icon="open" onClick={openLogin}>
                      {t('login.open')}
                    </HoverButton>
                    <HoverButton icon={copied ? 'check' : 'copy'} onClick={copyLogin}>
                      {copied ? t('login.copied') : t('login.copy')}
                    </HoverButton>
                  </div>
                </div>
              ) : null}
              {run.notes.length ? (
                <ul className="log selectable" ref={logRef}>
                  {run.notes.map((note, index) => (
                    <li key={index}>{tMessage(note)}</li>
                  ))}
                </ul>
              ) : null}
              {run.state === 'cancelled' ? <Notice icon="dot">{t('progress.cancelled')}</Notice> : null}
              {run.state === 'failed' ? (
                <Notice kind="error" icon="warning">
                  {tMessage(run.error)}
                  {run.error && !['files.mixed', 'files.write'].includes(run.error.code) ? (
                  <div>{t('progress.unchanged')}</div>
                ) : null}
                </Notice>
              ) : null}
            </Card>
          ) : null}

          {run.state === 'done' && summary ? (
            <Card title={t('result.title')}>
              <dl className="result-grid selectable">
                <dt>{t('result.folder')}</dt>
                <dd className="mono">{summary.folder}</dd>
                <dt>{t('result.files')}</dt>
                <dd className="mono">{summary.files.join(', ')}</dd>
                <dt>{t('result.tvs')}</dt>
                <dd className="mono">{summary.duids.join(', ')}</dd>
              </dl>
              <div className="folder-facts selectable">
                <div>
                  {t('result.author', { date: summary.author.notAfter })}
                  {summary.newAuthor ? '' : ` (${t('result.author_kept')})`}
                </div>
                <div>{t('result.distributor', { date: summary.distributor.notAfter })}</div>
              </div>
              <div className="row">
                <HoverButton icon="folder" onClick={() => invoke('open_folder', { path: summary.folder }).catch(() => {})}>
                  {t('result.open')}
                </HoverButton>
              </div>
              <Notice icon="dot">{t('result.nas', { files: nasFiles })}</Notice>
              {summary.newAuthor ? (
                <Notice kind="warn" icon="warning">
                  {t('result.new_author')}
                  {summary.authorBackup ? <div>{t('result.backup')}</div> : null}
                </Notice>
              ) : null}
              <div className="hint">{t('result.add_tv')}</div>
            </Card>
          ) : null}
        </div>
      </main>
    </div>
  );
}
