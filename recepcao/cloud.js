/* Recepção Dome — versão web: liga o app ao Supabase (dados, arquivos e login).
   Implementa a mesma interface que o app usa dentro do Claude (window.claude.use),
   para que o código do app continue igual nas duas versões. */
(function () {
  const T = 'rec_docs', BUCKET = 'rec-arquivos';
  const cfgOk = window.SUPABASE_URL && window.SUPABASE_ANON_KEY && !/COLE_AQUI/.test(window.SUPABASE_URL + window.SUPABASE_ANON_KEY);
  const BASE = location.origin + location.pathname.replace(/index\.html$/, '');
  window.REC_WEB = true;
  window.REC_ADMINS = ['joao.rangel@dome.services', 'marcia.rangel@dome.services'];
  window.REC_APP_URL = BASE + '?solicitar';
  const querSolicitar = () => /[?&]solicitar\b/.test(location.search) || /^#(nova-|inicio|minhas)/.test(location.hash);
  if (!cfgOk || typeof supabase === 'undefined') { aviso(); return; }

  const SB = supabase.createClient(window.SUPABASE_URL, window.SUPABASE_ANON_KEY, { auth: { persistSession: true, autoRefreshToken: true, storageKey: 'rec-auth' } });
  let user = null, pronto, liberar;
  pronto = new Promise(r => (liberar = r));

  const colDe = p => p.split('/').slice(0, -1).join('/');
  const ehObj = v => v && typeof v === 'object' && !Array.isArray(v);
  const mesclar = (a, b) => { const o = { ...a }; for (const k in b) o[k] = ehObj(b[k]) && ehObj(a[k]) ? mesclar(a[k], b[k]) : b[k]; return o; };
  const erro = e => ({ code: e && (e.code === '42501' || /row-level security|permission/i.test(e.message || '')) ? 'invalid_argument' : 'unavailable', message: (e && e.message) || String(e) });
  const snap = (p, d) => ({ id: p.split('/').pop(), exists: d != null, data: () => (d == null ? undefined : d), metadata: { fromCache: false, hasPendingWrites: false } });

  /* ---------- banco: documentos JSON em rec_docs ---------- */
  function criarDb() {
    const ouvintes = new Set();
    const avisar = c => ouvintes.forEach(f => f(c));
    async function lerDoc(p) { const { data, error } = await SB.from(T).select('data').eq('path', p).maybeSingle(); if (error) throw erro(error); return data ? data.data : null; }
    async function lerCol(c) { const { data, error } = await SB.from(T).select('path,data').eq('col', c).limit(10000); if (error) throw erro(error); return data || []; }
    const docRef = p => ({
      id: p.split('/').pop(), path: p,
      async get() { return snap(p, await lerDoc(p)); },
      async set(d) {
        const row = { path: p, col: colDe(p), data: d, updated_at: new Date().toISOString(), updated_by: user.id };
        const { error } = await SB.from(T).upsert(row); if (error) throw erro(error); avisar(row.col);
      },
      async update(d) {
        const atual = await lerDoc(p); if (atual == null) throw { code: 'invalid_argument', message: 'Documento não encontrado' };
        const { data, error } = await SB.from(T).update({ data: mesclar(atual, d), updated_at: new Date().toISOString(), updated_by: user.id }).eq('path', p).select('path');
        if (error) throw erro(error); if (!data || !data.length) throw { code: 'invalid_argument', message: 'Sem permissão para alterar' };
        avisar(colDe(p));
      },
      async delete() { const { error } = await SB.from(T).delete().eq('path', p); if (error) throw erro(error); avisar(colDe(p)); },
      onSnapshot(next, err) {
        let ultimo;
        const run = async () => { try { const d = await lerDoc(p); const k = JSON.stringify(d); if (k === ultimo) return; ultimo = k; next(snap(p, d)); } catch (e) { console.warn(e); if (err) err(e); } };
        const f = c => { if (c === '*' || c === colDe(p)) run(); }; ouvintes.add(f); run(); return () => ouvintes.delete(f);
      },
      collection: sub => colRef(p + '/' + sub),
    });
    const colRef = c => ({
      path: c, doc: id => docRef(c + '/' + id),
      onSnapshot(next, err) {
        let ocupado = false, deNovo = false, ultimo;
        const run = async () => {
          if (ocupado) { deNovo = true; return; } ocupado = true;
          try {
            const rows = await lerCol(c); const k = JSON.stringify(rows);
            if (k !== ultimo) { ultimo = k; const docs = rows.map(r => snap(r.path, r.data)); next({ docs, size: docs.length, empty: !docs.length, metadata: { fromCache: false, hasPendingWrites: false } }); }
          } catch (e) { console.warn(e); if (err) err(e); }
          finally { ocupado = false; if (deNovo) { deNovo = false; run(); } }
        };
        const f = cc => { if (cc === '*' || cc === c) run(); }; ouvintes.add(f); run(); return () => ouvintes.delete(f);
      },
    });
    SB.channel('rec-docs').on('postgres_changes', { event: '*', schema: 'public', table: T }, ev => {
      const p = (ev.new && ev.new.path) || (ev.old && ev.old.path); avisar(p ? colDe(p) : '*');
    }).subscribe();
    setInterval(() => { if (document.visibilityState === 'visible') avisar('*'); }, 30000);
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') avisar('*'); });
    return { doc: docRef, collection: colRef };
  }

  /* ---------- usuário ---------- */
  const anon = u => !!(u && (u.is_anonymous || !u.email));
  const solLocal = () => { try { return JSON.parse(localStorage.getItem('rec.sol') || '{}'); } catch (e) { return {}; } };
  const nomeDe = u => anon(u) ? (solLocal().nome || '') : ((u && u.user_metadata) || {}).nome || ((u && u.email) || '').split('@')[0];
  async function criarUser() {
    let dono = false;
    try { const { data } = await SB.rpc('rec_sou_dono'); dono = !!data; } catch (e) {}
    return {
      async me() { return { id: user.id, name: nomeDe(user), email: anon(user) ? (solLocal().email || '') : user.email }; },
      async isOwner() { return dono; },
      async canEdit() { return !anon(user); },
      async profiles(ids) {
        const { data } = await SB.from('rec_perfis').select('id,nome').in('id', ids);
        const o = {}; (data || []).forEach(r => { o[r.id] = { name: r.nome }; }); return o;
      },
    };
  }

  /* ---------- arquivos (fotos, assinaturas, comprovantes) ---------- */
  const extDe = f => { const n = (f && f.name) || ''; const m = n.match(/\.([a-z0-9]{1,5})$/i); if (m) return m[1].toLowerCase(); const t = (f && f.type) || ''; return t.includes('pdf') ? 'pdf' : t.includes('png') ? 'png' : t.includes('jpeg') ? 'jpg' : t.includes('webp') ? 'webp' : 'bin'; };
  const rnd = () => (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2)).replace(/-/g, '');
  const assets = {
    async upload(file) {
      const nome = `${new Date().toISOString().slice(0, 7)}/${rnd()}${rnd().slice(0, 8)}.${extDe(file)}`;
      const { error } = await SB.storage.from(BUCKET).upload(nome, file, { contentType: file.type || 'application/octet-stream', upsert: false });
      if (error) throw erro(error); return { id: nome };
    },
  };
  window.REC_BLOB = id => SB.storage.from(BUCKET).getPublicUrl(id).data.publicUrl;

  /* ---------- downloads ---------- */
  const downloads = {
    async save({ filename, data }) {
      const blob = data instanceof Blob ? data : new Blob([data], { type: /\.csv$/i.test(filename) ? 'text/csv;charset=utf-8' : 'application/octet-stream' });
      const url = URL.createObjectURL(blob); const a = document.createElement('a');
      a.href = url; a.download = filename; document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 4000); return { ok: true };
    },
  };

  let db = null, usr = null;
  window.claude = {
    async use(n) {
      await pronto;
      if (n === 'db') return db || (db = criarDb());
      if (n === 'user') return usr || (usr = await criarUser());
      if (n === 'assets') return assets;
      if (n === 'downloads') return downloads;
      return null;
    },
  };
  window.recSair = async () => {
    if (anon(user) && !confirm('Entrar com e-mail e senha (acesso da equipe da recepção)? Neste aparelho, a lista de solicitações feitas sem login deixará de aparecer.')) return;
    try { await SB.auth.signOut(); } catch (e) {} location.href = BASE;
  };
  // quem pede sem login: guarda nome e e-mail para preencher os próximos pedidos
  document.addEventListener('change', e => {
    const t = e.target; if (!user || !anon(user) || !t || !/^s_(nome|email)$/.test(t.id)) return;
    const o = solLocal(); o[t.id === 's_nome' ? 'nome' : 'email'] = t.value.trim(); localStorage.setItem('rec.sol', JSON.stringify(o));
    if (t.id === 's_nome' && o.nome) SB.rpc('rec_registrar_perfil', { p_nome: o.nome }).catch(() => {});
  }, true);

  async function entrou(u) {
    user = u; fecharTela(); window.recSairTxt = anon(u) ? '' : 'Sair';
    try { await SB.rpc('rec_registrar_perfil', { p_nome: nomeDe(u) }); } catch (e) {}
    liberar();
  }

  /* ---------- tela de acesso ---------- */
  const css = `
#recAuth{position:fixed;inset:0;z-index:999;background:#001e62;display:flex;flex-direction:column;align-items:center;justify-content:center;overflow-y:auto;padding:20px;font:16px/1.5 Calibri,Carlito,"Segoe UI",Roboto,Arial,sans-serif;color:#0b1a3b}
#recAuth form.bx{display:block;flex:none;gap:0;background:#fff;border-radius:14px;width:100%;max-width:400px;padding:28px 26px;box-shadow:0 20px 60px rgba(0,0,0,.35)}
#recAuth .lg{display:block;width:170px;margin:0 auto 22px}
#recAuth h1{font:700 22px/1.2 "DIN Next",Calibri,"Segoe UI",sans-serif;margin:0 0 4px;text-align:center}
#recAuth p.s{color:#55627f;font-size:14px;text-align:center;margin:0 0 18px}
#recAuth form label{display:block;width:auto;font-size:14px;font-weight:600;margin:12px 0 4px}
#recAuth form input{display:block;height:auto;min-height:0;width:100%;box-sizing:border-box;border:1px solid #c9d2e3;border-radius:9px;padding:10px 12px;font:inherit;background:#fff;color:#0b1a3b}
#recAuth input:focus{outline:2px solid #00bbdc;outline-offset:1px}
#recAuth button.p{width:100%;margin-top:18px;background:#001e62;color:#fff;border:0;border-radius:9px;padding:11px;font:inherit;font-weight:700;cursor:pointer}
#recAuth button.p:disabled{opacity:.6;cursor:default}
#recAuth .lk{background:none;border:0;color:#007f97;font:inherit;font-size:14px;cursor:pointer;padding:0;text-decoration:underline}
#recAuth .ft{text-align:center;margin-top:14px;font-size:14px;color:#55627f}
#recAuth .er{color:#b8322f;font-size:14px;margin-top:10px;min-height:1em}
#recAuth .okm{color:#11804a;font-size:14px;margin-top:10px}
#recAuth .solx{width:100%;max-width:400px;margin-top:16px;background:rgba(255,255,255,.08);border:1px solid rgba(255,255,255,.18);border-radius:14px;padding:16px 18px;color:#dfe8f5;text-align:center;display:flex;flex-direction:column;gap:4px;flex:none}
#recAuth .solx b{color:#fff;font-size:16px}#recAuth .solx span{font-size:14px}
#recAuth button.p2{margin-top:8px;background:#00bbdc;color:#001e62;border:0;border-radius:9px;padding:10px;font:inherit;font-weight:700;cursor:pointer}
#recLogo{display:block;flex:none;margin:0 auto 18px;width:190px;max-width:60vw}`;
  let modo = 'entrar';
  function tela(msg, ok) {
    let el = document.getElementById('recAuth');
    if (!el) { const st = document.createElement('style'); st.textContent = css; document.head.appendChild(st); el = document.createElement('div'); el.id = 'recAuth'; document.body.appendChild(el); }
    const cad = modo === 'cadastrar', rec = modo === 'recuperar', nova = modo === 'nova';
    el.innerHTML = `<img id="recLogo" src="logo-neg.png" alt="DOME"><form class="bx" novalidate>
      <h1>${cad ? 'Criar acesso' : rec ? 'Recuperar senha' : nova ? 'Nova senha' : 'Recepção Dome'}</h1>
      <p class="s">${cad ? 'Somente para a equipe da recepção já cadastrada pelos administradores.' : rec ? 'Enviaremos um link para o seu e-mail.' : nova ? 'Escolha a sua nova senha.' : 'Acesso da equipe da recepção'}</p>
      ${cad ? '<label for="rNome">Nome completo</label><input id="rNome" name="nome" autocomplete="name" required>' : ''}
      ${nova ? '' : '<label for="rEmail">E-mail</label><input id="rEmail" name="email" type="email" autocomplete="email" required>'}
      ${rec ? '' : `<label for="rSenha">Senha</label><input id="rSenha" name="senha" type="password" autocomplete="${cad || nova ? 'new-password' : 'current-password'}" minlength="6" required>`}
      ${cad || nova ? '<label for="rSenha2">Confirme a senha</label><input id="rSenha2" name="senha2" type="password" autocomplete="new-password" required>' : ''}
      <div class="${ok ? 'okm' : 'er'}" role="status">${msg || ''}</div>
      <button class="p" type="submit">${cad ? 'Criar acesso' : rec ? 'Enviar link' : nova ? 'Salvar senha' : 'Entrar'}</button>
      <div class="ft">${modo === 'entrar' ? 'Primeiro acesso da equipe? <button type="button" class="lk" data-m="cadastrar">Criar acesso</button><br><button type="button" class="lk" data-m="recuperar">Esqueci a senha</button>' : nova ? '' : '<button type="button" class="lk" data-m="entrar">Voltar para entrar</button>'}</div>
    </form>${modo === 'entrar' ? '<div class="solx"><b>Quer fazer uma solicitação?</b><span>Crachá, hotel, transfer ou aéreo — sem login.</span><button type="button" class="p2" id="recSol">Fazer uma solicitação</button></div>' : ''}`;
    const bs = el.querySelector('#recSol'); if (bs) bs.onclick = () => entrarSemLogin(bs);
    el.querySelectorAll('[data-m]').forEach(b => (b.onclick = () => { modo = b.dataset.m; tela(); }));
    const f = el.querySelector('form'); const ult = localStorage.getItem('rec.email'); if (ult && f.email) f.email.value = ult;
    f.onsubmit = async ev => {
      ev.preventDefault(); const bt = f.querySelector('button.p'); const er = m => { bt.disabled = false; tela(m); restaurar(); };
      const v = { nome: (f.nome || {}).value || '', email: ((f.email || {}).value || '').trim().toLowerCase(), senha: (f.senha || {}).value || '', senha2: (f.senha2 || {}).value || '' };
      const restaurar = () => { const g = document.querySelector('#recAuth form'); if (g.nome) g.nome.value = v.nome; if (g.email) g.email.value = v.email; };
      if (!nova && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(v.email)) return er('Informe um e-mail válido.');
      if (cad && v.nome.trim().split(/\s+/).length < 2) return er('Informe o nome completo.');
      if ((cad || nova) && v.senha.length < 6) return er('A senha precisa ter pelo menos 6 caracteres.');
      if ((cad || nova) && v.senha !== v.senha2) return er('As duas senhas não são iguais.');
      bt.disabled = true; bt.textContent = 'Aguarde…'; if (v.email) localStorage.setItem('rec.email', v.email);
      try {
        if (modo === 'entrar') {
          const { data, error } = await SB.auth.signInWithPassword({ email: v.email, password: v.senha });
          if (error) return er(/confirm/i.test(error.message) ? 'Confirme o seu e-mail pelo link que enviamos antes de entrar.' : /invalid|credentials/i.test(error.message) ? 'E-mail ou senha incorretos.' : 'Não foi possível entrar agora. Tente de novo.');
          return entrou(data.user);
        }
        if (cad) {
          const { data, error } = await SB.auth.signUp({ email: v.email, password: v.senha, options: { data: { nome: v.nome.trim() }, emailRedirectTo: window.REC_APP_URL } });
          if (error) return er(/cadastrad|not allowed|database error/i.test(error.message) ? 'Este e-mail não está na equipe da recepção. Peça a um administrador (João ou Márcia) para cadastrá-lo em Gestão › Equipe.' : /registered|exists/i.test(error.message) ? 'Este e-mail já tem acesso. Use "Entrar" ou "Esqueci a senha".' : /rate|limit/i.test(error.message) ? 'Muitos cadastros agora. Tente de novo em alguns minutos.' : 'Não foi possível criar o acesso: ' + error.message);
          if (data.session) return entrou(data.user);
          modo = 'entrar'; tela('Acesso criado. Abra o link enviado para ' + v.email + ' para confirmar e depois entre.', true); return;
        }
        if (rec) {
          const { error } = await SB.auth.resetPasswordForEmail(v.email, { redirectTo: window.REC_APP_URL });
          if (error) return er('Não foi possível enviar o link agora. Tente mais tarde.');
          modo = 'entrar'; tela('Se o e-mail tiver acesso, o link chegará em instantes.', true); return;
        }
        if (nova) {
          const { data, error } = await SB.auth.updateUser({ password: v.senha });
          if (error) return er('Não foi possível salvar a senha. Tente de novo.');
          return entrou(data.user);
        }
      } catch (e) { console.error(e); er('Sem conexão com o servidor. Tente de novo.'); }
    };
    const pri = f.querySelector('input'); if (pri && !pri.value) pri.focus();
  }
  let anonSalvo = null;
  async function entrarSemLogin(bt) {
    if (bt) { bt.disabled = true; bt.textContent = 'Abrindo…'; }
    if (anonSalvo) { history.replaceState(null, '', BASE + '?solicitar#inicio'); return entrou(anonSalvo); }
    try {
      const { data, error } = await SB.auth.signInAnonymously();
      if (error) throw error;
      if (!/^#(nova-|inicio|minhas)/.test(location.hash)) history.replaceState(null, '', BASE + '?solicitar#inicio');
      return entrou(data.user);
    } catch (e) { console.error(e); modo = 'entrar'; tela('Não foi possível abrir as solicitações agora. Tente de novo em instantes.'); }
  }
  function fecharTela() { const el = document.getElementById('recAuth'); if (el) el.remove(); }
  function aviso() {
    document.addEventListener('DOMContentLoaded', () => {
      const m = document.getElementById('main'); if (m) m.innerHTML = '<div class="empty"><b>Configuração pendente</b>Não foi possível conectar ao servidor. Confira a internet e recarregue a página.</div>';
    });
  }

  SB.auth.onAuthStateChange((ev, sess) => {
    if (ev === 'PASSWORD_RECOVERY') { modo = 'nova'; tela(); }
    else if (ev === 'SIGNED_OUT' && user) location.reload();
  });
  const iniciar = async () => {
    const h = location.hash;
    if (/type=recovery/.test(h)) return; // o evento PASSWORD_RECOVERY abre a tela de nova senha
    let s = null; try { s = (await SB.auth.getSession()).data.session; } catch (e) {}
    if (s && s.user && anon(s.user) && !querSolicitar()) { anonSalvo = s.user; tela(); }  // endereço principal: sempre a tela de acesso da equipe
    else if (s && s.user) entrou(s.user); else if (querSolicitar()) { tela(); entrarSemLogin(document.getElementById('recSol')); } else tela();
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', iniciar); else iniciar();
})();
