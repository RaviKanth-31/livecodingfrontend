import React, { useEffect, useRef, useState } from 'react';
import Editor from '@monaco-editor/react';
import debounce from 'lodash.debounce';
import axios from 'axios';

// Replace the existing WSMsg union with this:
interface WSMsg {
  type: string;
  roomId?: string;
  code?: string;
  languageId?: number;
  payload?: any;
  sessionId?: string;
  socketId?: string;
  username?: string;
  // allow additional fields if backend sends extras
  [key: string]: any;
}


interface Peer { socketId: string; username?: string; }

const WS_URL = import.meta.env.VITE_WS_URL || `ws://localhost:8080/ws`;
const API_BASE = import.meta.env.VITE_API_BASE || `http://localhost:8080/api`;

const LANGS = [
  { id: 71, name: 'Python 3 (71)', monaco: 'python' },
  { id: 62, name: 'Java (62)', monaco: 'java' },
  { id: 52, name: 'C++ (52)', monaco: 'cpp' },
];

function buildMsg(type: string, payload: Record<string, any> = {}) {
  return JSON.stringify({ type, ...payload });
}

export default function App(){
  const wsRef = useRef<WebSocket | null>(null);
  const reconnectTimerRef = useRef<number | null>(null);

  const [connected, setConnected] = useState(false);
  const [roomId, setRoomId] = useState<string>('');
  const [username, setUsername] = useState<string>(() => localStorage.getItem('lc_username') || 'Ravi');
  const [peers, setPeers] = useState<Peer[]>([]);
  const [code, setCode] = useState<string>(() => localStorage.getItem('lc_code') || 'print("hello world")');
  const [languageId, setLanguageId] = useState<number>(() => parseInt(localStorage.getItem('lc_lang') || '71', 10));
  const [output, setOutput] = useState<string>('');
  const [running, setRunning] = useState<boolean>(false);
  const [statusMsg, setStatusMsg] = useState<string>('disconnected');

  // connect WS
  function connectWebSocket() {
    if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) return;
    setStatusMsg('connecting...');
    try {
      const socket = new WebSocket(WS_URL);
      wsRef.current = socket;

      socket.onopen = () => {
        setConnected(true);
        setStatusMsg('connected');
        // auto-join if we have a roomId
        if (roomId) {
          socket.send(buildMsg('join', { roomId, username, role: 'candidate' }));
        }
      };

      socket.onclose = () => {
        setConnected(false);
        setStatusMsg('disconnected — reconnecting in 2s');
        // reconnect
        if (reconnectTimerRef.current) window.clearTimeout(reconnectTimerRef.current);
        reconnectTimerRef.current = window.setTimeout(connectWebSocket, 2000);
      };

      socket.onerror = (e) => {
        console.error('ws error', e);
      };

      socket.onmessage = (ev) => {
        try {
          const msg = JSON.parse(ev.data) as WSMsg;
          handleWsMessage(msg);
        } catch (err) {
          console.error('invalid ws msg', err, ev.data);
        }
      };
    } catch (err) {
      console.error('ws connect fail', err);
    }
  }

  useEffect(() => {
    connectWebSocket();
    return () => {
      if (reconnectTimerRef.current) window.clearTimeout(reconnectTimerRef.current);
      if (wsRef.current) wsRef.current.close();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // handle incoming messages
  function handleWsMessage(msg: WSMsg) {
    switch (msg.type) {
      case 'joined':
        if (msg.code != null) { setCode(String(msg.code)); localStorage.setItem('lc_code', String(msg.code)); }
        if (msg.languageId != null) { setLanguageId(Number(msg.languageId)); localStorage.setItem('lc_lang', String(msg.languageId)); }
        setStatusMsg(`joined ${msg.roomId}`);
        setRoomId(msg.roomId || '');
        break;

      case 'peer-joined':
        setPeers((p) => {
          const existing = p.some(x => x.socketId === (msg as any).sessionId);
          if (existing) return p;
          return [...p, { socketId: String((msg as any).sessionId || (msg as any).socketId), username: (msg as any).username }];
        });
        break;

      case 'peer-left':
        setPeers(p => p.filter(x => x.socketId !== String((msg as any).socketId)));
        break;

      case 'code-update':
        if ((msg as any).sessionId !== undefined && (msg as any).sessionId === (wsRef.current as any)?.id) {
          // originated from ourselves — ignore
        } else {
          if ((msg as any).code != null) {
            setCode(String((msg as any).code));
            localStorage.setItem('lc_code', String((msg as any).code));
          }
        }
        break;

      case 'execution-started':
        setRunning(true);
        setOutput('Running...');
        break;

      case 'execution-result':
        setRunning(false);
        setOutput(formatExecutionResult((msg as any).payload));
        break;

      case 'execution-error':
        setRunning(false);
        setOutput(`Execution error:\n${JSON.stringify((msg as any).payload || msg, null, 2)}`);
        break;

      case 'error':
        setOutput(`Error: ${JSON.stringify((msg as any).payload)}`);
        break;

      default:
        console.debug('unhandled msg', msg);
    }
  }

  function formatExecutionResult(payload: any) {
    if (!payload) return 'No result';
    try {
      const parts: string[] = [];
      if (payload.stdout) parts.push(`STDOUT:\n${payload.stdout}`);
      if (payload.stderr) parts.push(`STDERR:\n${payload.stderr}`);
      if (payload.compile_output) parts.push(`COMPILE:\n${payload.compile_output}`);
      if (payload.status) parts.push(`STATUS: ${JSON.stringify(payload.status)}`);
      if (payload.time) parts.push(`TIME: ${payload.time}`);
      if (payload.memory) parts.push(`MEM: ${payload.memory}`);
      return parts.filter(Boolean).join('\n\n') || JSON.stringify(payload, null, 2);
    } catch (e) {
      return String(payload);
    }
  }

  // debounce sending code-change
  const sendCodeChange = useRef(
    debounce((c: string, lang: number) => {
      if (!wsRef.current || wsRef.current.readyState !== WebSocket.OPEN) return;
      wsRef.current.send(buildMsg('code-change', { roomId, code: c, languageId: lang }));
    }, 300)
  ).current;

  function onEditorChange(value?: string) {
    const v = value ?? '';
    setCode(v);
    localStorage.setItem('lc_code', v);
    sendCodeChange(v, languageId);
  }

  async function createRoom() {
    try {
      const r = await axios.post(`${API_BASE}/create-room`);
      const newId = r.data.roomId;
      setRoomId(newId);
      if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
        wsRef.current.send(buildMsg('join', { roomId: newId, username, role: 'candidate' }));
      }
    } catch (e: any) {
      console.error('create room failed', e);
      alert('Create room failed: ' + (e?.message || 'unknown'));
    }
  }

  function joinRoom() {
    if (!roomId) return alert('enter room id');
    if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
      wsRef.current.send(buildMsg('join', { roomId, username, role: 'candidate' }));
    } else {
      connectWebSocket();
      setTimeout(() => {
        if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
          wsRef.current.send(buildMsg('join', { roomId, username, role: 'candidate' }));
        }
      }, 500);
    }
  }

  function runCode() {
    if (!wsRef.current || wsRef.current.readyState !== WebSocket.OPEN) {
      return alert('Not connected');
    }
    setOutput('Submitting for execution...');
    setRunning(true);
    wsRef.current.send(buildMsg('run', { roomId, code, languageId, stdin: '' }));
  }

  function onLanguageChange(e: React.ChangeEvent<HTMLSelectElement>) {
    const id = parseInt(e.target.value, 10);
    setLanguageId(id);
    localStorage.setItem('lc_lang', String(id));
    if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
      wsRef.current.send(buildMsg('code-change', { roomId, code, languageId: id }));
    }
  }

  return (
    <div className="app">
      <div className="left">
        <div className="controls">
          <input placeholder="Room id (or create)" value={roomId} onChange={(e)=>setRoomId(e.target.value)} />
          <button onClick={createRoom}>Create Room</button>
          <button onClick={joinRoom}>Join Room</button>
          <input placeholder="Your name" value={username} onChange={(e)=>{ setUsername(e.target.value); localStorage.setItem('lc_username', e.target.value);} } style={{width:120}} />
          <select value={languageId} onChange={onLanguageChange}>
            {LANGS.map(l => <option key={l.id} value={l.id}>{l.name}</option>)}
          </select>
          <button onClick={runCode} disabled={running} style={{marginLeft:8}}>{running ? 'Running...' : 'Run'}</button>
        </div>

        <div className="editorWrap">
          <Editor
            height="100%"
            defaultLanguage={LANGS.find(l => l.id === languageId)?.monaco || 'python'}
            value={code}
            onChange={onEditorChange}
            options={{
              minimap: { enabled: false },
              fontSize: 14,
              wordWrap: 'on',
            }}
          />
        </div>

        <div className="status small">Status: {statusMsg} • Connected: {connected ? 'yes' : 'no'} • Peers: {peers.length}</div>
      </div>

      <div className="right">
        <div style={{display:'flex', gap:8, alignItems:'center'}}>
          <div style={{flex:1}}><h4>Execution Output</h4></div>
          <div className="small">Autosave: local</div>
        </div>

        <div className="output">
          {output || 'No output yet.'}
        </div>

        <div style={{marginTop:8}}>
          <h4>Peers</h4>
          <div className="peers">
            {peers.length === 0 ? <div className="small">No peers</div> : peers.map(p => (
              <div key={p.socketId}>{p.username || 'peer'} — {p.socketId}</div>
            ))}
          </div>
        </div>

        <div style={{marginTop:8}}>
          <h4>Debug / Controls</h4>
          <div className="small">WebSocket URL: <code>{WS_URL}</code></div>
          <div style={{marginTop:6}}>
            <button onClick={() => { if (wsRef.current) wsRef.current.close(); setStatusMsg('closed'); }}>Disconnect</button>
            <button style={{marginLeft:6}} onClick={() => connectWebSocket()}>Reconnect</button>
          </div>
        </div>
      </div>
    </div>
  );
}
