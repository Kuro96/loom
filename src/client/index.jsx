import { useLayoutEffect, useRef, useState } from 'react';
import { Button, IconEllipsisOutlineRegular, Menu } from '@deepseek-ai/dsh-client-ui-primitives';
import { LoomPanel } from './workbench.jsx';
import { styles } from './styles.mjs';
import { createLoomApi } from './api.mjs';
import { WorkspaceReader } from './workspace-reader.jsx';
import { readWorkspaceFile } from './file-preview.mjs';
import { documentViews } from './document-views.jsx';
import { sessionNavigation, SessionReturn } from './session-return.jsx';

export const name = 'loom';
export const inject = ['connection', 'slots', 'sessions', 'uiSession', 'uiWorkspace', 'conversation', 'layout', 'remote', 'remote.workspaceFiles', 'locale', 'documentPreviews', 'fileDrag'];

function EmbeddedConversation({ renderSlot, renderFactorySlot }) {
  return <>
    {renderSlot('loom.conversation.tabs', {})}
    {renderFactorySlot('conversation.content', { variant: 'embedded', phase: 'active', hero: false })}
  </>;
}

function ConversationTabs({ useConversationViews, useEntryPins, useStore, selectView, t }) {
  const tabs = useConversationViews(value => value);
  const unpinned = useEntryPins(value => value);
  const selected = useStore(state => state.view);
  const active = tabs.some(tab => tab.id === selected) ? selected : 'chat';
  const row = useRef(null);
  const [limit, setLimit] = useState(1);
  const [menuOpen, setMenuOpen] = useState(false);
  useLayoutEffect(() => {
    const element = row.current;
    if (!element) return;
    const measure = () => setLimit(Math.max(1, Math.floor((element.clientWidth - 48) / 120)));
    const observer = new ResizeObserver(measure);
    measure();
    observer.observe(element);
    return () => observer.disconnect();
  }, [tabs.length > 1]);
  if (tabs.length < 2) return null;
  const chat = tabs.filter(tab => tab.id === 'chat');
  const other = tabs.filter(tab => tab.id !== 'chat');
  const visible = [...chat, ...other.filter(tab => !unpinned.includes(tab.id))].slice(0, limit);
  const overflow = other.filter(tab => !visible.includes(tab));
  return <header ref={row} className="loom-conversation-tabs">
    <div role="tablist" aria-label={t('session.moreViews')} data-conversation-tabs="">
      {visible.map(tab => <button key={tab.id} type="button" role="tab" aria-selected={tab.id === active}
        title={tab.label} onClick={() => selectView(tab.id)}><span>{tab.label}</span></button>)}
    </div>
    <Menu open={menuOpen} portal autoFocus items={overflow.length ? overflow : other} selectedId={active}
      onClose={() => setMenuOpen(false)} onSelect={id => { selectView(id); setMenuOpen(false); }}
      anchor={<Button type="button" size="sm" aria-label={t('session.moreViews')} aria-haspopup="menu"
        aria-expanded={menuOpen} data-active={overflow.some(tab => tab.id === active) || undefined}
        onClick={() => setMenuOpen(open => !open)}><IconEllipsisOutlineRegular size={13} /></Button>} />
  </header>;
}

export function apply(ctx) {
  const api = createLoomApi((channel, endpoint, payload) => ctx.connection.rpc.call(channel, endpoint, payload));
  const navigation=sessionNavigation(ctx);
  const views=documentViews(ctx);
  const unavailable=()=>Promise.reject(new Error('DSH Office 预览服务暂不可用。'));
  let convert=unavailable;
  ctx.inject(['remote','remote.officeKit'], scope=>{
    convert=(id,path,signal)=>scope.remote.officeKit.render(id,path,'foreground',signal);
    scope.effect(()=>()=>{convert=unavailable;});
  });
  const injected = {
    api,
    previewNavigation: navigation,
    retain: async (id, signal) => {
      if (!Object.hasOwn(ctx.sessions.list.getSnapshot().byId, id)) await ctx.sessions.refresh();
      signal.throwIfAborted();
      return ctx.sessions.retain(id, { source: 'loomConversation', signal, facets: { conversation: true } });
    },
    openMain: navigation.open,
    WorkspaceReader: props => <WorkspaceReader {...props} views={views} />,
    readFile: readWorkspaceFile(ctx.remote.workspaceFiles, (id,path,signal)=>convert(id,path,signal)),
  };
  ctx.slots.inject('shell.overlay',()=>ctx.slots.register({name:'shell.overlay',id:'loom.session-return',inject:()=>({navigation})},SessionReturn));
  ctx.effect(() => {
    const element = document.createElement('style');
    element.dataset.plugin = 'dsh-loom';
    element.textContent = styles + __LOOM_DOCUMENT_CSS__;
    document.head.appendChild(element);
    return () => element.remove();
  }, 'loom: workbench styles');
  ctx.slots.inject('main', function* () {
    yield ctx.slots.register({ name: 'main', key: 'loom',
      children: { 'loom.conversation': { kind: 'single', scope: 'session' } },
      inject: () => injected,
    }, LoomPanel);
    yield ctx.slots.register({ name: 'loom.conversation',
      children: { 'loom.conversation.tabs': { kind: 'single', scope: 'session' } },
    }, EmbeddedConversation);
    yield ctx.slots.inject('conversation.session.header', () => {
      // Reuse the host's session store and view actions alongside the embedded content.
      const [native] = ctx.slots.entriesOfSlot('conversation.session.header');
      return ctx.slots.register({ name: 'loom.conversation.tabs', locale: 'conversation',
        store: native.store, inject: native.inject,
      }, ConversationTabs);
    });
  });
  ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({ name: 'sidebar.panellist', id: 'loom', label: 'Loom 工作台', order: 30 },
    ({ size }) => <span aria-hidden="true" style={{ fontSize: size, lineHeight: 1 }}>◫</span>));
}
