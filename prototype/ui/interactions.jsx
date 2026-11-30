import { useId, useLayoutEffect, useRef, useState } from 'react';
import { CircleHelp, ShieldCheck } from 'lucide-react';
import { memberName } from './agent-members.jsx';
import { PathText } from './file-reference-name.jsx';

function InteractionInput({ field }) {
  const [other, setOther] = useState(false);
  const id = useId();
  const help = field.description ? `${id}-description` : undefined;
  const choices = field.options ?? [];
  const select = choices.length > 0 && !field.secret;
  const text = { id: select ? undefined : id, name: field.id, required: field.required,
    'aria-label': select ? `${field.label}（其他）` : undefined, 'aria-describedby': help, defaultValue: field.prefill };
  return <div className="interaction-field" data-wide={field.description || field.multiline ? true : undefined}>
    <label htmlFor={id}>{field.label}</label>
    {field.description && <small id={help}>{field.description}</small>}
    {select && <select id={id} aria-describedby={help} required={field.required && !other}
      name={other ? undefined : field.id} onChange={event => setOther(event.target.value === '@other')}>
      <option value="">请选择</option>
      {choices.map(choice => <option key={choice.id} value={choice.id} title={choice.description}>{choice.label}</option>)}
      {field.allowOther && <option value="@other">其他</option>}
    </select>}
    {(!select || other) && (field.multiline && !field.secret
      ? <textarea {...text} rows={2} />
      : <input {...text} type={field.secret ? 'password' : 'text'} />)}
  </div>;
}

function ApprovalDetails({ request, item }) {
  const operation = request.operation;
  const command = operation?.kind === 'command' ? operation.command || item?.command : undefined;
  const cwd = operation?.cwd || item?.cwd;
  const files = operation?.kind === 'files' ? item?.files?.map(file => file.path).filter(Boolean) : undefined;
  const permissions = operation?.permissions;
  return <>
    {(request.actor || cwd || operation?.target || operation?.root) && <dl className="approval-context">
      {request.actor && <div><dt>子代理</dt><dd>{memberName(request.actor)}</dd></div>}
      {cwd && <div><dt>工作目录</dt><dd><PathText path={cwd} /></dd></div>}
      {operation?.target && <div><dt>目标</dt><dd>{[operation.protocol, operation.target].filter(Boolean).join(' · ')}</dd></div>}
      {operation?.root && <div><dt>写入范围</dt><dd><PathText path={operation.root} /></dd></div>}
    </dl>}
    {(command || files?.length || permissions) ? <div className="approval-operation">
      {command && <pre aria-label="待执行命令">{command}</pre>}
      {Boolean(files?.length) && <pre aria-label="待修改文件">{files.join('\n')}</pre>}
      {permissions && <pre aria-label="请求的权限">{JSON.stringify(permissions, null, 2)}</pre>}
    </div> : null}
    {request.detail && <p className="approval-reason">{request.detail}</p>}
  </>;
}

function InteractionCard({ request, count, respond, item, host, focusTarget, restoreFocus, latestMessageAction }) {
  const sending = useRef(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState('');
  const approval = request.kind === 'approval';
  const Icon = approval ? ShieldCheck : CircleHelp;
  useLayoutEffect(() => {
    const region = focusTarget.current;
    return () => {
      restoreFocus.current = region.contains(region.ownerDocument.activeElement);
    };
  }, [focusTarget, restoreFocus]);

  async function answer(reply) {
    if (sending.current) return;
    sending.current = true;
    setBusy(true);
    setFailure('');
    try { await respond(request.id, reply); }
    catch (error) { setFailure(error.message || '提交失败，请重试。'); }
    finally {
      sending.current = false;
      setBusy(false);
    }
  }

  const actions = <div className="approval-actions">
    {failure && <span className="approval-error" role="alert">{failure}</span>}
    {request.cancel && <button type="button" aria-disabled={busy || undefined}
      onClick={() => answer({ cancelled: true })}>取消</button>}
    {approval ? request.choices.map(choice => <button type="button" key={choice.id} aria-disabled={busy || undefined}
      data-effect={choice.effect} data-remember={choice.remember || undefined}
      onClick={() => answer({ choice: choice.id })}>{choice.label}</button>)
      : <button className="primary" aria-disabled={busy || undefined}>提交回答</button>}
  </div>;
  return <section className="approval" aria-label={request.title} ref={focusTarget} tabIndex={-1}
    data-kind={request.kind} aria-busy={busy || undefined}>
    <header><Icon size={16} aria-hidden="true" /><strong>{request.title}</strong>
      {count > 1 && <small>还有 {count - 1} 项</small>}<small className="approval-host" title={host}>{host}</small></header>
    {approval ? <>
      <div className="approval-body" role="group" aria-label="操作详情" tabIndex={0}>
        <ApprovalDetails request={request} item={item} />
      </div>
      {actions}
    </> : <form onSubmit={event => {
      event.preventDefault();
      answer({ values: Object.fromEntries(new FormData(event.currentTarget)) });
    }}>
      <div className="approval-body">
        {request.detail && <p className="approval-reason">{request.detail}</p>}
        {request.fields.length > 0 && <div className="interaction-fields">
          {request.fields.map(field => <InteractionInput key={field.id} field={field} />)}
        </div>}
      </div>
      {actions}
    </form>}
    {latestMessageAction}
  </section>;
}

export function Interactions({ requests, respond, item, host, focusTarget, returnFocus, latestMessageAction }) {
  const request = requests[0];
  const key = request ? JSON.stringify([request.turnId, request.id]) : null;
  const restoreFocus = useRef(false);
  useLayoutEffect(() => {
    if (!restoreFocus.current) return;
    restoreFocus.current = false;
    (focusTarget.current ?? returnFocus.current)?.focus({ preventScroll: true });
  }, [key, focusTarget, returnFocus]);
  return <>
    <span className="interaction-announcement" role="status">
      {request && (request.kind === 'approval' ? '等待审批' : '等待回答')}
    </span>
    {request && <InteractionCard key={key} request={request} count={requests.length} respond={respond} item={item} host={host}
      focusTarget={focusTarget} restoreFocus={restoreFocus} latestMessageAction={latestMessageAction} />}
  </>;
}
