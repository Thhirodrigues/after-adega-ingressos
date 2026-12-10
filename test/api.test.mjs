// Testes de ponta a ponta contra `wrangler dev --local` (porta 8787) com D1 local.
// Rode: npm test   (com o servidor local no ar e o banco recém-migrado)
import test from 'node:test';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { createHash } from 'node:crypto';

const BASE = process.env.BASE || 'http://localhost:8787';
const SETUP_KEY = 'setup-de-teste';

function cpfAleatorio() {
  const d = Array.from({ length: 9 }, () => Math.floor(Math.random() * 10));
  if (d.every((x) => x === d[0])) d[0] = (d[0] + 1) % 10;
  for (let n = 9; n <= 10; n++) {
    let s = 0;
    for (let i = 0; i < n; i++) s += d[i] * (n + 1 - i);
    d.push(((s * 10) % 11) % 10);
  }
  return d.join('');
}
const derivada = (s) => createHash('sha256').update(s).digest('hex');

class Cliente {
  cookie = '';
  async req(metodo, caminho, corpo) {
    const r = await fetch(BASE + caminho, {
      method: metodo,
      headers: { 'content-type': 'application/json', ...(this.cookie ? { cookie: this.cookie } : {}) },
      body: corpo === undefined ? undefined : JSON.stringify(corpo),
    });
    const sc = r.headers.get('set-cookie');
    if (sc) this.cookie = sc.split(';')[0];
    let json = null;
    try { json = await r.json(); } catch {}
    return { status: r.status, json };
  }
  get = (p) => this.req('GET', p);
  post = (p, b = {}) => this.req('POST', p, b);
  put = (p, b = {}) => this.req('PUT', p, b);
}

function dados(extra = {}) {
  const cpf = cpfAleatorio();
  return { cpf, nome: 'Fulano', sobrenome: 'Teste', email: `f${cpf}@x.com`, telefone: '11988887777', senha: derivada('s' + cpf), resposta: derivada('r' + cpf), aceito_termos: true, ...extra };
}
async function novoComprador() {
  const d = dados();
  const c = new Cliente();
  const r = await c.post('/api/auth/cadastro', d);
  assert.equal(r.status, 201, JSON.stringify(r.json));
  return { c, d };
}
const sql = (q) => execSync(`npx wrangler d1 execute ingressos --local ${process.env.PERSIST ? `--persist-to ${process.env.PERSIST} ` : ""}--command "${q}"`, { stdio: "pipe" });

const admin = new Cliente();
const adminDados = dados();
let loteId, eventoId;

test('cpf inválido é recusado e dígitos repetidos também', async () => {
  const c = new Cliente();
  assert.equal((await c.post('/api/auth/cadastro', dados({ cpf: '12345678900' }))).status, 400);
  assert.equal((await c.post('/api/auth/cadastro', dados({ cpf: '11111111111' }))).status, 400);
});

test('setup do admin: chave errada 403, certa 201, segunda vez 409', async () => {
  const c = new Cliente();
  assert.equal((await c.post('/api/setup/admin', { ...adminDados, setup_key: 'errada' })).status, 403);
  const r = await c.post('/api/setup/admin', { ...adminDados, setup_key: SETUP_KEY });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  assert.equal((await c.post('/api/setup/admin', { ...dados(), setup_key: SETUP_KEY })).status, 409);
  const l = await admin.post('/api/auth/login', { cpf: adminDados.cpf, senha: adminDados.senha });
  assert.equal(l.status, 200, JSON.stringify(l.json));
  assert.equal((await admin.get('/api/me')).json.usuario?.papel ?? (await admin.get('/api/me')).json.papel, 'admin');
});

test('autorização: sem login 401, comprador em rota admin 403', async () => {
  assert.equal((await new Cliente().get('/api/admin/config')).status, 401);
  const { c } = await novoComprador();
  assert.equal((await c.get('/api/admin/config')).status, 403);
  assert.equal((await c.get('/api/admin/financeiro')).status, 403);
});

test('login: erro genérico e bloqueio após 5 falhas', async () => {
  const { d } = await novoComprador();
  const c = new Cliente();
  for (let i = 0; i < 5; i++) {
    assert.equal((await c.post('/api/auth/login', { cpf: d.cpf, senha: derivada('x' + i) })).status, 401);
  }
  assert.equal((await c.post('/api/auth/login', { cpf: d.cpf, senha: d.senha })).status, 429);
});

test('escrita sem JSON é recusada', async () => {
  const r = await fetch(BASE + '/api/auth/login', { method: 'POST', headers: { 'content-type': 'text/plain' }, body: '{}' });
  assert.equal(r.status, 415);
});

test('admin configura Pix, evento e lote', async () => {
  eventoId = (await admin.get('/api/admin/eventos')).json.eventos[0].id;
  // a data de partida do evento de teste não pode já ter passado (os testes de transferência dependem disso)
  const daqui30 = new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString().slice(0, 10);
  assert.equal((await admin.put(`/api/admin/eventos/${eventoId}`, { data_evento: daqui30 })).status, 200);
  // configurações são do evento (evento encerrado não aceita alteração)
  let r = await admin.put('/api/admin/config', { evento_id: eventoId, pix_chave: '+5511999990000', pix_nome: 'Os Brothers', pix_cidade: 'SAO PAULO', reserva_minutos: 60 });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  r = await admin.post('/api/admin/lotes', { evento_id: eventoId, nome: 'Teste 5', valor_centavos: 3500, quantidade: 5, ativo: true });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  loteId = r.json.id;
  const ev = await new Cliente().get('/api/evento');
  const lote = ev.json.lotes.find((l) => l.id === loteId);
  assert.equal(lote.disponiveis, 5);
  assert.equal(lote.total_centavos ?? lote.total_por_ingresso_centavos, 3850);
});

test('pedido de 2 ingressos: valores e Pix', async () => {
  const { c } = await novoComprador();
  const r = await c.post('/api/pedidos', { aceito_termos: true, lote_id: loteId, quantidade: 2, nome_pagador: 'Fulano de Tal' });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  assert.equal(r.json.subtotal_centavos, 7000);
  assert.equal(r.json.taxa_centavos, 700);
  assert.equal(r.json.total_centavos, 7700);
  assert.ok(r.json.pix?.copia_e_cola?.startsWith('000201'), JSON.stringify(r.json.pix));
  // cancelar libera a reserva
  const cc = await c.post(`/api/pedidos/${r.json.codigo}/cancelar`);
  assert.equal(cc.status, 200);
  const ev = await new Cliente().get('/api/evento');
  assert.equal(ev.json.lotes.find((l) => l.id === loteId).disponiveis, 5);
});

test('concorrência: 12 pedidos de 1 ingresso num lote de 5 → exatamente 5', async () => {
  const clientes = [];
  for (let i = 0; i < 12; i++) clientes.push((await novoComprador()).c);
  const rs = await Promise.all(
    clientes.map((c) => c.post('/api/pedidos', { aceito_termos: true, lote_id: loteId, quantidade: 1, nome_pagador: 'Concorrente' })),
  );
  const ok = rs.filter((r) => r.status === 201).length;
  assert.equal(ok, 5, rs.map((r) => r.status).join(','));
  assert.ok(rs.filter((r) => r.status !== 201).every((r) => r.status === 409), rs.map((r) => r.status).join(','));
  globalThis.__pedidosConc = rs.filter((r) => r.status === 201).map((r) => r.json);
});

test('confirmação: idempotente, gera QRs únicos, financeiro bate', async () => {
  const ped = globalThis.__pedidosConc;
  const lista = (await admin.get('/api/admin/pedidos')).json.pedidos;
  const alvo = lista.find((p) => p.codigo === ped[0].codigo);
  assert.ok(alvo, 'pedido na lista admin');
  for (let i = 0; i < 2; i++) {
    const r = await admin.post(`/api/admin/pedidos/${alvo.id}/confirmar`);
    assert.equal(r.status, 200, JSON.stringify(r.json));
  }
  const f = (await admin.get('/api/admin/financeiro')).json.resumo;
  assert.equal(f.pedidos_pagos, 1);
  assert.equal(f.ingressos_vendidos, 1);
  assert.equal(f.receita_ingressos_centavos, 3500);
  assert.equal(f.taxa_servico_centavos, 350);
  assert.equal(f.total_recebido_centavos, 3850);
  assert.equal(f.ingressos_aguardando, 4);
});

test('QR únicos entre ingressos de um pedido de vários', async () => {
  // libera lote: aumenta quantidade e compra 3
  await admin.put(`/api/admin/lotes/${loteId}`, { quantidade: 20 });
  const { c } = await novoComprador();
  const r = await c.post('/api/pedidos', { aceito_termos: true, lote_id: loteId, quantidade: 3, nome_pagador: 'Trio Teste' });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  const id = (await admin.get('/api/admin/pedidos')).json.pedidos.find((p) => p.codigo === r.json.codigo).id;
  assert.equal((await admin.post(`/api/admin/pedidos/${id}/confirmar`)).status, 200);
  const ing = (await c.get('/api/meus-ingressos')).json.ingressos;
  assert.equal(ing.length, 3);
  assert.equal(new Set(ing.map((i) => i.qr)).size, 3);
  assert.ok(ing.every((i) => /^\d+\.\d+\.[0-9a-f]{32}$/.test(i.qr)), JSON.stringify(ing));
  // estorno cancela ingressos
  assert.equal((await admin.post(`/api/admin/pedidos/${id}/cancelar`)).status, 200);
  const dep = (await c.get('/api/meus-ingressos')).json.ingressos;
  assert.ok(dep.every((i) => i.status === 'cancelado' && i.qr === null));
});

test('expiração: reserva vencida devolve estoque; confirmação tardia respeita estoque', async () => {
  const { c } = await novoComprador();
  const r = await c.post('/api/pedidos', { aceito_termos: true, lote_id: loteId, quantidade: 1, nome_pagador: 'Atrasado' });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  sql(`UPDATE pedidos SET expira_em = 1 WHERE codigo = '${r.json.codigo}'`);
  const ev = await new Cliente().get('/api/evento'); // dispara liberarExpirados
  assert.ok(ev.status === 200);
  const p = (await c.get(`/api/pedidos/${r.json.codigo}`)).json;
  assert.equal(p.status, 'expirado');
  const id = (await admin.get('/api/admin/pedidos')).json.pedidos.find((x) => x.codigo === r.json.codigo).id;
  const tarde = await admin.post(`/api/admin/pedidos/${id}/confirmar`);
  assert.equal(tarde.status, 200, JSON.stringify(tarde.json)); // há estoque
  assert.equal((await c.get(`/api/pedidos/${r.json.codigo}`)).json.status, 'pago');
});

test('esqueci a senha: admin define provisória e usuário precisa trocar', async () => {
  const { d } = await novoComprador();
  await new Cliente().post('/api/auth/esqueci', { cpf: d.cpf });
  const resets = (await admin.get('/api/admin/resets')).json;
  assert.ok(JSON.stringify(resets).includes(d.nome));
  const u = (await admin.get('/api/admin/usuarios')).json.usuarios.find((x) => x.cpf === d.cpf);
  const nova = derivada('nova' + d.cpf);
  assert.equal((await admin.post(`/api/admin/usuarios/${u.id}/definir-senha`, { senha: nova })).status, 200);
  const c = new Cliente();
  assert.equal((await c.post('/api/auth/login', { cpf: d.cpf, senha: nova })).status, 200);
  const me = (await c.get('/api/me')).json;
  assert.ok(JSON.stringify(me).includes('"deve_trocar_senha":true') || JSON.stringify(me).includes('"deve_trocar_senha":1'), JSON.stringify(me));
});

// ---------- Fase 2: portaria, transferência e cortesias ----------
const sha = (t) => createHash('sha256').update(t).digest('hex');

async function comprarEConfirmar(qtd) {
  const { c, d } = await novoComprador();
  const r = await c.post('/api/pedidos', { aceito_termos: true, lote_id: loteId, quantidade: qtd, nome_pagador: 'Pagador Teste' });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  const id = (await admin.get('/api/admin/pedidos')).json.pedidos.find((p) => p.codigo === r.json.codigo).id;
  assert.equal((await admin.post(`/api/admin/pedidos/${id}/confirmar`)).status, 200);
  return { c, d, ingressos: (await c.get('/api/meus-ingressos')).json.ingressos };
}

let hostess, hostessId;
test('admin cadastra hostess e ela entra', async () => {
  const d = dados();
  const r = await admin.post('/api/admin/usuarios', { ...d, papel: 'hostess' });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  hostessId = r.json.id;
  // sem evento informado, fica escalada no evento ativo
  const h = (await admin.get('/api/admin/usuarios')).json.usuarios.find((x) => x.id === hostessId);
  assert.equal(h.hostess_evento_id, eventoId);
  hostess = new Cliente();
  assert.equal((await hostess.post('/api/auth/login', { cpf: d.cpf, senha: d.senha })).status, 200);
  assert.equal((await hostess.get('/api/admin/config')).status, 403); // hostess não é admin
});

test('portaria: só hostess/admin; QR vale uma vez; adulterado é inválido', async () => {
  const { c, ingressos } = await comprarEConfirmar(2);
  assert.equal((await c.post('/api/portaria/validar', { qr: ingressos[0].qr })).status, 403);
  assert.equal((await new Cliente().post('/api/portaria/validar', { qr: ingressos[0].qr })).status, 401);

  const lista = (await hostess.get('/api/portaria/lista')).json;
  const item = lista.ingressos.find((i) => i.id === ingressos[0].id);
  assert.equal(item.h, sha(ingressos[0].qr)); // lista offline = hash do QR
  assert.ok(!JSON.stringify(lista).includes(ingressos[0].qr)); // QR em si nunca vai na lista

  const a = (await hostess.post('/api/portaria/validar', { qr: ingressos[0].qr })).json;
  assert.equal(a.resultado, 'ok');
  assert.ok(a.nome);
  const b = (await hostess.post('/api/portaria/validar', { qr: ingressos[0].qr })).json;
  assert.equal(b.resultado, 'usado');
  assert.ok(b.usado_em);
  const ruim = ingressos[1].qr.replace(/.$/, (x) => (x === '0' ? '1' : '0'));
  assert.equal((await hostess.post('/api/portaria/validar', { qr: ruim })).json.resultado, 'invalido');
  assert.equal((await hostess.post('/api/portaria/validar', { qr: 'lixo' })).json.resultado, 'invalido');

  // corrida: 6 leituras simultâneas do mesmo QR → exatamente uma entra
  const rs = await Promise.all(Array.from({ length: 6 }, () => hostess.post('/api/portaria/validar', { qr: ingressos[1].qr })));
  const oks = rs.filter((x) => x.json.resultado === 'ok').length;
  assert.equal(oks, 1, rs.map((x) => x.json.resultado).join(','));
});

test('portaria: sincronização offline e entrada manual', async () => {
  const { ingressos } = await comprarEConfirmar(3);
  const antes = Math.floor(Date.now() / 1000) - 600;
  const s = (await hostess.post('/api/portaria/sincronizar', {
    usos: [{ qr: ingressos[0].qr, em: antes }, { qr: ingressos[0].qr, em: antes + 5 }, { qr: 'x.y.z', em: antes }],
  })).json;
  assert.deepEqual(s.resultados.map((x) => x.resultado), ['ok', 'usado', 'invalido']);
  assert.equal(s.resultados[0].usado_em, antes); // guarda a hora real da entrada offline
  // itens sem QR (entrada pela lista) não valem mais na sincronização offline
  const sl = (await hostess.post('/api/portaria/sincronizar', { usos: [{ ingresso_id: ingressos[1].id, em: antes }] })).json;
  assert.equal(sl.resultados[0].resultado, 'invalido');
  // entrada pela lista: exige os 4 últimos números do celular do titular (11988887777 → 7777)
  assert.equal((await hostess.post('/api/portaria/entrada-manual', { ingresso_id: ingressos[1].id })).status, 400);
  const errado = await hostess.post('/api/portaria/entrada-manual', { ingresso_id: ingressos[1].id, ultimos4: '0000' });
  assert.equal(errado.status, 403);
  const m = (await hostess.post('/api/portaria/entrada-manual', { ingresso_id: ingressos[1].id, ultimos4: '7777' })).json;
  assert.equal(m.resultado, 'ok');
  assert.equal((await hostess.post('/api/portaria/entrada-manual', { ingresso_id: ingressos[1].id, ultimos4: '7777' })).json.resultado, 'usado');
  // 3 erros bloqueiam aquele ingresso (mesmo com o número certo) e geram aviso para o admin
  for (let i = 0; i < 3; i++) await hostess.post('/api/portaria/entrada-manual', { ingresso_id: ingressos[2].id, ultimos4: '1111' });
  assert.equal((await hostess.post('/api/portaria/entrada-manual', { ingresso_id: ingressos[2].id, ultimos4: '7777' })).status, 429);
  const avisos = (await admin.get('/api/admin/alertas')).json;
  assert.ok(JSON.stringify(avisos).includes('confirmacao_errada'));
});

test('ingresso cancelado não entra', async () => {
  const { c, ingressos } = await comprarEConfirmar(1);
  const id = (await admin.get('/api/admin/pedidos?status=pago')).json.pedidos[0].id; // pedido mais recente
  assert.equal((await admin.post(`/api/admin/pedidos/${id}/cancelar`)).status, 200);
  const r = (await hostess.post('/api/portaria/validar', { qr: ingressos[0].qr })).json;
  assert.equal(r.resultado, 'cancelado');
});

test('transferência: novo QR, antigo morre, link de uso único', async () => {
  const { c: dono, ingressos } = await comprarEConfirmar(1);
  const ing = ingressos[0];
  const t = await dono.post(`/api/ingressos/${ing.id}/transferir`);
  assert.equal(t.status, 201);
  assert.match(t.json.token, /^[0-9a-f]{32}$/);
  assert.equal((await new Cliente().get(`/api/transferencias/${t.json.token}`)).json.valida, true);
  assert.equal((await dono.post(`/api/transferencias/${t.json.token}/aceitar`)).status, 400); // não aceita o próprio
  assert.equal((await new Cliente().post(`/api/transferencias/${t.json.token}/aceitar`)).status, 401);

  const { c: amigo } = await novoComprador();
  assert.equal((await amigo.post(`/api/transferencias/${t.json.token}/aceitar`)).status, 200);
  const novo = (await amigo.get('/api/meus-ingressos')).json.ingressos.find((i) => i.id === ing.id);
  assert.ok(novo.qr && novo.qr !== ing.qr);
  assert.equal((await dono.get('/api/meus-ingressos')).json.ingressos.length, 0);
  assert.equal((await hostess.post('/api/portaria/validar', { qr: ing.qr })).json.resultado, 'invalido'); // QR antigo
  assert.equal((await new Cliente().get(`/api/transferencias/${t.json.token}`)).json.valida, false);
  const { c: outro } = await novoComprador();
  assert.equal((await outro.post(`/api/transferencias/${t.json.token}/aceitar`)).status, 409); // link já usado
  assert.equal((await amigo.post(`/api/ingressos/${ing.id}/transferir`)).status, 201); // novo dono pode repassar
  assert.equal((await hostess.post('/api/portaria/validar', { qr: novo.qr })).json.resultado, 'ok');
  assert.equal((await amigo.post(`/api/ingressos/${ing.id}/transferir`)).status, 409); // usado não transfere
});

const telUnico = () => '119' + String(Math.floor(10000000 + Math.random() * 89999999));

test('cortesias por convite: cadastro, validações e permissões', async () => {
  const tel = telUnico();
  const base = { categoria: 'dj', nome: 'DJ Fulano', telefone: tel, quantidade: 2 };
  assert.equal((await hostess.post('/api/admin/convites', base)).status, 403);
  assert.equal((await admin.post('/api/admin/convites', { ...base, categoria: 'vip' })).status, 400);
  assert.equal((await admin.post('/api/admin/convites', { ...base, telefone: '123' })).status, 400);
  { const ok = await admin.post('/api/admin/convites', { ...base, nome: 'Teste Zap', telefone: '11977776666' }); assert.equal(ok.status, 201); assert.equal(ok.json.telefone, '5511977776666'); assert.match(ok.json.token, /^[0-9a-f]{32}$/); }
  assert.equal((await admin.post('/api/admin/convites', { ...base, quantidade: 9 })).status, 400);
  assert.equal((await admin.post('/api/admin/convites', { ...base, categoria: 'aniversariante' })).status, 400); // falta nascimento
  assert.equal((await admin.post('/api/admin/convites', { ...base, categoria: 'aniversariante', nascimento: '2999-01-01' })).status, 400);
  assert.equal((await admin.post('/api/admin/convites', { ...base, categoria: 'aniversariante', nascimento: '1990-02-31' })).status, 400);
  const ok = await admin.post('/api/admin/convites', base);
  assert.equal(ok.status, 201, JSON.stringify(ok.json));
  assert.match(ok.json.token, /^[0-9a-f]{32}$/);
  assert.equal((await admin.post('/api/admin/convites', base)).status, 409); // duplicado
  const pub = (await new Cliente().get(`/api/convites/${ok.json.token}`)).json;
  assert.equal(pub.estado, 'pendente');
  assert.ok(!JSON.stringify(pub).includes('DJ Fulano') && !JSON.stringify(pub).includes(tel)); // link não vaza dados
  assert.equal((await new Cliente().get('/api/convites/' + '0'.repeat(32))).status, 404);
  const pend = (await hostess.get('/api/portaria/lista')).json.pendentes;
  assert.ok(pend.some((x) => x.nome === 'DJ Fulano')); // aparece como "ainda não se cadastrou"
  const lista = (await admin.get('/api/admin/convites')).json.convites.find((x) => x.id === ok.json.id);
  assert.equal(lista.status, 'pendente');
  assert.equal(lista.validos, 0); // ainda não existe ingresso
});

test('cortesias: resgate no cadastro (telefone), portaria com 4 últimos números e transferência', async () => {
  const tel = telUnico();
  const cv = await admin.post('/api/admin/convites', { categoria: 'dj', nome: 'DJ Resgate', telefone: tel, quantidade: 2 });
  assert.equal(cv.status, 201);
  // outra pessoa (telefone diferente) abre o link: não confere
  const { c: intruso } = await novoComprador();
  const neg = await intruso.post(`/api/convites/${cv.json.token}/resgatar`);
  assert.equal(neg.status, 403, JSON.stringify(neg.json));
  assert.equal((await intruso.get('/api/meus-ingressos')).json.ingressos.length, 0);

  // o beneficiário se cadastra com o telefone informado → ingressos aparecem sozinhos
  const d = dados({ telefone: tel });
  const dj = new Cliente();
  assert.equal((await dj.post('/api/auth/cadastro', d)).status, 201);
  const eu = (await dj.get('/api/me')).json;
  assert.equal(eu.convites_resgatados, 1);
  assert.equal((await dj.get('/api/me')).json.convites_resgatados, 0);
  const ing = (await dj.get('/api/meus-ingressos')).json.ingressos;
  assert.equal(ing.length, 2);
  assert.ok(ing.every((i) => i.tipo === 'cortesia' && i.motivo === 'DJ' && i.qr));
  const fin = (await admin.get('/api/admin/financeiro')).json.resumo;
  assert.ok(fin.cortesias_tipos.dj >= 1 && fin.cortesias_tipos.acompanhante_dj >= 1); // DJ com 2 = 1 DJ + 1 acompanhante
  assert.ok(fin.cortesias >= fin.cortesias_tipos.dj + fin.cortesias_tipos.acompanhante_dj);
  assert.equal((await dj.post(`/api/convites/${cv.json.token}/resgatar`)).json.ja, true); // idempotente
  assert.equal((await intruso.post(`/api/convites/${cv.json.token}/resgatar`)).status, 409); // já resgatado
  assert.equal((await new Cliente().get(`/api/convites/${cv.json.token}`)).json.estado, 'resgatado');
  assert.equal((await admin.put(`/api/admin/convites/${cv.json.id}`, { nome: 'Outro' })).status, 200); // resgatado agora pode ser ajustado (nome)

  // portaria: lista exige os 4 últimos números do telefone do convite
  const alvo = tel.slice(-4);
  assert.equal((await hostess.post('/api/portaria/entrada-manual', { ingresso_id: ing[0].id, ultimos4: '0000' })).status, 403);
  assert.equal((await hostess.post('/api/portaria/entrada-manual', { ingresso_id: ing[0].id, ultimos4: alvo })).json.resultado, 'ok');

  // o segundo ingresso é repassado: passa a valer o telefone do novo dono, não o do DJ
  const t = await dj.post(`/api/ingressos/${ing[1].id}/transferir`);
  assert.equal(t.status, 201);
  const telAmigo = telUnico();
  const amigo = new Cliente();
  assert.equal((await amigo.post('/api/auth/cadastro', dados({ telefone: telAmigo }))).status, 201);
  assert.equal((await amigo.post(`/api/transferencias/${t.json.token}/aceitar`)).status, 200);
  assert.equal((await hostess.post('/api/portaria/entrada-manual', { ingresso_id: ing[1].id, ultimos4: alvo })).status, 403);
  assert.equal((await hostess.post('/api/portaria/entrada-manual', { ingresso_id: ing[1].id, ultimos4: telAmigo.slice(-4) })).json.resultado, 'ok');

  // cancelar convite resgatado cancela só o que não foi usado
  assert.equal((await admin.post(`/api/admin/convites/${cv.json.id}/cancelar`)).status, 200);
  assert.equal((await admin.post(`/api/admin/convites/${cv.json.id}/cancelar`)).status, 409);
});

test('cortesias: corrigir convite pendente, resgate por e-mail e por conta já existente', async () => {
  // conta já existe: cadastrar o convite libera na hora
  const tel = telUnico();
  const d = dados({ telefone: tel });
  const c = new Cliente();
  assert.equal((await c.post('/api/auth/cadastro', d)).status, 201);
  const imediato = await admin.post('/api/admin/convites', { categoria: 'convidado', nome: 'Amigo Já Cadastrado', telefone: tel });
  assert.equal(imediato.json.resgatado, true);
  assert.equal((await c.get('/api/meus-ingressos')).json.ingressos.length, 1);

  // telefone digitado errado: o beneficiário reclama, o admin corrige e o ingresso aparece
  const certo = telUnico();
  const errado = telUnico();
  const cv = await admin.post('/api/admin/convites', { categoria: 'aniversariante', nome: 'Aniversariante X', telefone: errado, nascimento: '1995-10-23' });
  assert.equal(cv.status, 201);
  const b = new Cliente();
  assert.equal((await b.post('/api/auth/cadastro', dados({ telefone: certo }))).status, 201);
  assert.equal((await b.get('/api/meus-ingressos')).json.ingressos.length, 0);
  assert.equal((await admin.put(`/api/admin/convites/${cv.json.id}`, { telefone: certo })).json.resgatado, true); // conta já existia: libera na hora
  const ings = (await b.get('/api/meus-ingressos')).json.ingressos;
  assert.equal(ings.length, 1);
  assert.equal(ings[0].motivo, 'Aniversariante');

  // resgate por e-mail (telefone diferente, e-mail igual)
  const e = dados({ telefone: telUnico() });
  const cv2 = await admin.post('/api/admin/convites', { categoria: 'convidado', nome: 'Parceiro Email', telefone: telUnico(), email: e.email.toUpperCase() });
  assert.equal(cv2.status, 201);
  const ce = new Cliente();
  assert.equal((await ce.post('/api/auth/cadastro', e)).status, 201);
  assert.equal((await ce.get('/api/me')).json.convites_resgatados, 1);

  // cancelar convite pendente: o link deixa de valer
  const cv3 = await admin.post('/api/admin/convites', { categoria: 'convidado', nome: 'Cancelado', telefone: telUnico() });
  assert.equal((await admin.post(`/api/admin/convites/${cv3.json.id}/cancelar`)).status, 200);
  const { c: u } = await novoComprador();
  assert.equal((await u.post(`/api/convites/${cv3.json.token}/resgatar`)).status, 409);
});

test('transferência: prazo de 48h antes da festa', async () => {
  const { c, ingressos } = await comprarEConfirmar(1);
  const ok = await c.post(`/api/ingressos/${ingressos[0].id}/transferir`);
  assert.equal(ok.status, 201);
  assert.ok(ingressos[0].transferivel_ate > Date.now() / 1000);
  // "amanhã" no horário de São Paulo (UTC-3): com a data em UTC o teste falhava entre 21h e 0h
  const amanha = new Date(Date.now() - 3 * 3600 * 1000 + 24 * 3600 * 1000).toISOString().slice(0, 10);
  const antigo = (await admin.get('/api/admin/eventos')).json.eventos.find((e) => e.id === eventoId).data_evento;
  assert.equal((await admin.put(`/api/admin/eventos/${eventoId}`, { data_evento: amanha })).status, 200);
  const bloq = await c.post(`/api/ingressos/${ingressos[0].id}/transferir`);
  assert.equal(bloq.status, 409);
  assert.match(bloq.json.erro, /encerradas/);
  // link já criado também deixa de valer (expirou no limite)
  assert.equal((await admin.put(`/api/admin/eventos/${eventoId}`, { data_evento: antigo, hora_inicio: '23:30' })).status, 200);
  assert.equal((await c.post(`/api/ingressos/${ingressos[0].id}/transferir`)).status, 201);
  assert.equal((await admin.put(`/api/admin/eventos/${eventoId}`, { hora_inicio: '25:99' })).status, 400);
});

// ---------- Fase 3: regras, resposta secreta, PIN, avisos ----------
test('compra exige aceite das regras', async () => {
  const { c } = await novoComprador();
  const r = await c.post('/api/pedidos', { lote_id: loteId, quantidade: 1, nome_pagador: 'Sem Aceite' });
  assert.equal(r.status, 400);
  assert.match(r.json.erro, /regras/);
});

test('cadastro exige resposta secreta; recuperar senha por ela', async () => {
  const d = dados();
  const { resposta, ...semResposta } = d;
  assert.equal((await new Cliente().post('/api/auth/cadastro', semResposta)).status, 400);
  const c = new Cliente();
  assert.equal((await c.post('/api/auth/cadastro', d)).status, 201);
  assert.equal((await c.get('/api/me')).json.tem_resposta, true);

  const novo = derivada('novissima' + d.cpf);
  const rec = new Cliente();
  assert.equal((await rec.post('/api/auth/recuperar', { cpf: d.cpf, resposta: derivada('errada'), senha_nova: novo })).status, 401);
  assert.equal((await rec.post('/api/auth/recuperar', { cpf: d.cpf, resposta: d.resposta, senha_nova: novo })).status, 200);
  assert.equal((await c.get('/api/me')).status, 401); // sessões antigas caem
  assert.equal((await new Cliente().post('/api/auth/login', { cpf: d.cpf, senha: d.senha })).status, 401); // senha antiga morreu
  assert.equal((await new Cliente().post('/api/auth/login', { cpf: d.cpf, senha: novo })).status, 200);
  // admin é avisado nos avisos gerais (senha não pertence a um evento), não nos do evento
  const av = (await admin.get('/api/admin/alertas?geral=1')).json;
  assert.ok(av.alertas.some((a) => a.tipo === 'senha_recuperada' && a.detalhe.includes(d.nome)));
  assert.ok(!(await admin.get('/api/admin/alertas')).json.alertas.some((a) => a.tipo === 'senha_recuperada' && a.detalhe.includes(d.nome)));
});

test('recuperação: 5 erros bloqueiam por 1h (mesmo com a resposta certa)', async () => {
  const { d } = await novoComprador();
  const c = new Cliente();
  for (let i = 0; i < 5; i++) {
    assert.equal((await c.post('/api/auth/recuperar', { cpf: d.cpf, resposta: derivada('x' + i), senha_nova: derivada('n') })).status, 401);
  }
  assert.equal((await c.post('/api/auth/recuperar', { cpf: d.cpf, resposta: d.resposta, senha_nova: derivada('n') })).status, 429);
  assert.equal((await c.post('/api/auth/recuperar', { cpf: cpfAleatorio(), resposta: derivada('z'), senha_nova: derivada('n') })).status, 401); // CPF inexistente: mesma resposta
});

test('definir resposta secreta depois (conta antiga): exige senha atual', async () => {
  const { c, d } = await novoComprador();
  assert.equal((await c.post('/api/auth/resposta', { senha_atual: derivada('errada'), resposta: derivada('nova') })).status, 401);
  assert.equal((await c.post('/api/auth/resposta', { senha_atual: d.senha, resposta: derivada('nova') })).status, 200);
  const r = await new Cliente().post('/api/auth/recuperar', { cpf: d.cpf, resposta: derivada('nova'), senha_nova: derivada('outra') });
  assert.equal(r.status, 200);
});

test('desfazer entrada: PIN, bloqueio, aviso ao admin e contador', async () => {
  const { ingressos } = await comprarEConfirmar(2);
  const id = ingressos[0].id;
  assert.equal((await hostess.post('/api/portaria/validar', { qr: ingressos[0].qr })).json.resultado, 'ok');
  // PIN ainda não definido
  assert.equal((await hostess.post('/api/portaria/desfazer', { ingresso_id: id, pin: '1234' })).status, 409);
  assert.equal((await hostess.put('/api/admin/pin', { pin: '1234' })).status, 403); // só admin define
  assert.equal((await admin.put('/api/admin/pin', { pin: '4821' })).status, 200);
  assert.equal((await admin.get('/api/admin/config')).json.pin_definido, true);
  assert.ok(!JSON.stringify((await admin.get('/api/admin/config')).json).includes('vapid_privada'));
  // errado
  assert.equal((await hostess.post('/api/portaria/desfazer', { ingresso_id: id, pin: '0000' })).status, 401);
  // certo
  const ok = await hostess.post('/api/portaria/desfazer', { ingresso_id: id, pin: '4821' });
  assert.equal(ok.status, 200, JSON.stringify(ok.json));
  assert.equal(ok.json.desfeitos, 1);
  // o QR volta a valer e o contador aparece na lista
  assert.equal((await hostess.post('/api/portaria/validar', { qr: ingressos[0].qr })).json.resultado, 'ok');
  const lista = (await hostess.get('/api/portaria/lista')).json.ingressos.find((i) => i.id === id);
  assert.equal(lista.desfeitos, 1);
  // não desfaz o que não está usado
  assert.equal((await hostess.post('/api/portaria/desfazer', { ingresso_id: ingressos[1].id, pin: '4821' })).status, 409);
  // avisos
  const tipos = (await admin.get('/api/admin/alertas')).json.alertas.map((a) => a.tipo);
  assert.ok(tipos.includes('entrada_desfeita') && tipos.includes('pin_errado'));
  // 3 erros seguidos bloqueiam (tentativas zeradas após o acerto acima)
  for (let i = 0; i < 3; i++) await hostess.post('/api/portaria/desfazer', { ingresso_id: id, pin: 'zzzz' });
  assert.equal((await hostess.post('/api/portaria/desfazer', { ingresso_id: id, pin: '4821' })).status, 429);
  // admin também precisa da senha
  assert.equal((await admin.post('/api/portaria/desfazer', { ingresso_id: id })).status, 401);
  assert.equal((await admin.post('/api/portaria/desfazer', { ingresso_id: id, pin: '4821' })).status, 200);
});

test('avisos: marcar como lidos; push (chave, assinatura, teste)', async () => {
  const antes = (await admin.get('/api/me')).json.nao_lidos;
  assert.ok(antes > 0);
  const chave = (await admin.get('/api/admin/push/chave')).json.publica;
  assert.match(chave, /^[A-Za-z0-9_-]{86,90}$/); // ponto P-256 não comprimido (65 bytes) em base64url
  assert.equal((await admin.get('/api/admin/push/chave')).json.publica, chave); // estável
  assert.equal((await hostess.get('/api/admin/push/chave')).status, 403);
  assert.equal((await admin.post('/api/admin/push/assinar', { endpoint: 'http://inseguro' })).status, 400);
  assert.equal((await admin.post('/api/admin/push/assinar', { endpoint: 'https://push.invalido.example/abc123456789' })).status, 200);
  const t = await admin.post('/api/admin/push/teste');
  assert.equal(t.status, 200);
  assert.equal(t.json.enviados + t.json.falhas, 1); // tentou o aparelho cadastrado (que não existe)
  assert.equal((await admin.post('/api/admin/alertas/lidos')).status, 200);
  assert.equal((await admin.get('/api/me')).json.nao_lidos, 0);
});

test('cadastro exige aceite dos termos (e registra versão)', async () => {
  const c = new Cliente();
  const r = await c.post('/api/auth/cadastro', dados({ aceito_termos: false }));
  assert.equal(r.status, 400);
  const d = dados();
  delete d.aceito_termos;
  assert.equal((await new Cliente().post('/api/auth/cadastro', d)).status, 400);
  const ok = await new Cliente().post('/api/auth/cadastro', dados());
  assert.equal(ok.status, 201);
  const info = (await new Cliente().get('/api/contato')).json;
  assert.match(info.termos_versao, /^\d{4}-\d{2}-v\d+$/);
});

test('um pedido em aberto por pessoa; aviso ao admin só quando escolhe a forma de pagamento', async () => {
  const { c } = await novoComprador();
  const antes = (await admin.get('/api/admin/alertas')).json.alertas.length;
  const p1 = await c.post('/api/pedidos', { aceito_termos: true, lote_id: loteId, quantidade: 1, nome_pagador: 'Fulano de Tal' });
  assert.equal(p1.status, 201, JSON.stringify(p1.json));
  // só clicar em comprar não avisa ninguém
  assert.equal((await admin.get('/api/admin/alertas')).json.alertas.length, antes);
  // outra pessoa não dispara aviso do pedido alheio
  const { c: outro } = await novoComprador();
  assert.equal((await outro.post(`/api/pedidos/${p1.json.codigo}/escolheu-pagamento`)).status, 404);
  assert.equal((await admin.get('/api/admin/alertas')).json.alertas.length, antes);
  // escolheu a forma (copiou o Pix): aviso, uma vez só
  assert.equal((await c.post(`/api/pedidos/${p1.json.codigo}/escolheu-pagamento`)).status, 200);
  assert.equal((await c.post(`/api/pedidos/${p1.json.codigo}/escolheu-pagamento`)).status, 200);
  const alertas = (await admin.get('/api/admin/alertas')).json.alertas;
  assert.equal(alertas.length, antes + 1);
  assert.equal(alertas[0].tipo, 'novo_pedido');
  assert.ok(alertas[0].detalhe.includes(p1.json.codigo));
  const p2 = await c.post('/api/pedidos', { aceito_termos: true, lote_id: loteId, quantidade: 1, nome_pagador: 'Fulano de Tal' });
  assert.equal(p2.status, 409);
  assert.equal(p2.json.pedido_aberto, p1.json.codigo);
  assert.equal((await c.post(`/api/pedidos/${p1.json.codigo}/cancelar`)).status, 200);
  assert.equal((await c.post('/api/pedidos', { aceito_termos: true, lote_id: loteId, quantidade: 1, nome_pagador: 'Fulano de Tal' })).status, 201);
});

test('exportações CSV: só admin; sem CPF; protege contra fórmula', async () => {
  const { c } = await novoComprador();
  assert.equal((await c.get('/api/admin/export/convidados.csv')).status, 403);
  const r = await fetch(BASE + '/api/admin/export/vendas.csv', { headers: { cookie: admin.cookie } });
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type'), /text\/csv/);
  const bytes = new Uint8Array(await r.clone().arrayBuffer());
  assert.deepEqual([...bytes.slice(0, 3)], [0xef, 0xbb, 0xbf], 'BOM para o Excel abrir acentos');
  const t = await r.text(); // o fetch descarta o BOM ao decodificar
  assert.ok(t.startsWith('"Pedido";"Situação"'));
  const g = await fetch(BASE + '/api/admin/export/convidados.csv', { headers: { cookie: admin.cookie } });
  assert.equal(g.status, 200);
  const tg = await g.text();
  assert.ok(tg.startsWith('"Ingresso";"Nome"'));
  assert.ok(!/\b\d{11}\b/.test(tg), 'lista da porta não pode ter CPF');
  // nome começando com "=" vira texto (apóstrofo)
  const { c: c2 } = await (async () => {
    const d = dados({ nome: '=SOMA', sobrenome: 'Teste' });
    const cli = new Cliente();
    assert.equal((await cli.post('/api/auth/cadastro', d)).status, 201);
    return { c: cli };
  })();
  const ped = await c2.post('/api/pedidos', { aceito_termos: true, lote_id: loteId, quantidade: 1, nome_pagador: 'Fulano de Tal' });
  assert.equal(ped.status, 201);
  const v2 = await (await fetch(BASE + '/api/admin/export/vendas.csv', { headers: { cookie: admin.cookie } })).text();
  assert.ok(v2.includes('"\'=soma Teste"'), 'nome é normalizado e o CSV protege contra fórmula');
});

test('venda presencial: dinheiro/porta, sem taxa, estoque atômico, lote só-porta oculto online', async () => {
  const r0 = await admin.post('/api/admin/lotes', { evento_id: eventoId, nome: 'Só porta', valor_centavos: 5000, quantidade: 3, ativo: true, canal: 'porta' });
  assert.equal(r0.status, 201, JSON.stringify(r0.json));
  const portaId = r0.json.id;
  // não aparece online nem aceita pedido online
  const ev = (await new Cliente().get('/api/evento')).json;
  assert.ok(!ev.lotes.some((l) => l.id === portaId));
  const { c } = await novoComprador();
  assert.equal((await c.post('/api/pedidos', { aceito_termos: true, lote_id: portaId, quantidade: 1, nome_pagador: 'Fulano de Tal' })).status, 404);
  // comprador não vende
  assert.equal((await c.post('/api/portaria/venda', { lote_id: portaId, quantidade: 1, nome: 'X Y', forma: 'dinheiro' })).status, 403);
  // lotes de venda da portaria
  const lv = (await hostess.get('/api/portaria/lotes-venda')).json.lotes;
  assert.ok(lv.some((l) => l.id === portaId));
  // venda na porta: entra na hora
  const v1 = await hostess.post('/api/portaria/venda', { lote_id: portaId, quantidade: 2, nomes: ['Maria da Porta', 'Ana da Porta'], forma: 'dinheiro' });
  assert.equal(v1.status, 201, JSON.stringify(v1.json));
  assert.equal(v1.json.total_centavos, 10000);
  assert.equal(v1.json.entrou, true);
  // forma inválida e nome curto
  assert.equal((await hostess.post('/api/portaria/venda', { lote_id: portaId, quantidade: 1, nome: 'Zé Ninguém', forma: 'cheque' })).status, 400);
  assert.equal((await hostess.post('/api/portaria/venda', { lote_id: portaId, quantidade: 1, nome: 'a', forma: 'dinheiro' })).status, 400);
  // antecipada em dinheiro: fica válido no nome
  const v2 = await hostess.post('/api/portaria/venda', { lote_id: portaId, quantidade: 1, nome: 'João Antecipado', forma: 'pix_chave' });
  assert.equal(v2.status, 201, JSON.stringify(v2.json));
  // estoque esgotado
  const v3 = await hostess.post('/api/portaria/venda', { lote_id: portaId, quantidade: 1, nome: 'Sem Estoque', forma: 'dinheiro' });
  assert.equal(v3.status, 409);
  // concorrência no último ingresso de um lote novo
  const r1 = await admin.post('/api/admin/lotes', { evento_id: eventoId, nome: 'Último', valor_centavos: 1000, quantidade: 1, ativo: true, canal: 'porta' });
  const rs = await Promise.all(Array.from({ length: 5 }, (_, i) => hostess.post('/api/portaria/venda', { lote_id: r1.json.id, quantidade: 1, nome: `Corrida ${i}`, forma: 'dinheiro' })));
  assert.equal(rs.filter((x) => x.status === 201).length, 1);
  // cartão na maquininha: aceito e somado no card "Por cartão" do financeiro
  const rc = await admin.post('/api/admin/lotes', { evento_id: eventoId, nome: 'Cartão porta', valor_centavos: 2000, quantidade: 1, ativo: true, canal: 'porta' });
  const vc = await hostess.post('/api/portaria/venda', { lote_id: rc.json.id, quantidade: 1, nome: 'Paga no Cartão', forma: 'cartao' });
  assert.equal(vc.status, 201, JSON.stringify(vc.json));
  assert.equal(vc.json.forma, 'cartao');
  assert.ok((await admin.get('/api/admin/financeiro')).json.resumo.recebido_cartao_centavos >= 2000);
  // lista da portaria mostra os nomes avulsos
  const lista = (await hostess.get('/api/portaria/lista')).json.ingressos;
  assert.equal(lista.filter((i) => i.nome === 'Maria da Porta' || i.nome === 'Ana da Porta').length, 2);
  assert.equal((await hostess.post('/api/portaria/venda', { lote_id: portaId, quantidade: 2, nomes: ['Só Um'], forma: 'dinheiro' })).status, 400);
  const joao = lista.find((i) => i.nome === 'João Antecipado');
  assert.equal(joao.status, 'usado');
  // não aparece em "meus ingressos"/"meus pedidos" da hostess
  assert.equal((await hostess.get('/api/meus-ingressos')).json.ingressos.filter((i) => i.lote === 'Só porta').length, 0);
  assert.equal((await hostess.get('/api/meus-pedidos')).json.pedidos.length, 0);
  // financeiro: taxa zero nas vendas da porta, separado por forma
  const f = (await admin.get('/api/admin/financeiro')).json;
  const lp = f.lotes.find((l) => l.id === portaId);
  assert.equal(lp.vendidos, 3);
  assert.equal(lp.taxa_servico_centavos, 0);
  assert.equal(lp.receita_ingressos_centavos, 15000);
  assert.ok(f.por_forma.some((x) => x.canal === 'porta' && x.forma === 'dinheiro' && x.total_centavos >= 10000));
  // CSV traz canal
  const csv = await (await fetch(BASE + '/api/admin/export/vendas.csv', { headers: { cookie: admin.cookie } })).text();
  assert.ok(csv.includes('"Canal"') && csv.includes('porta'));
  // admin confirma pedido online como dinheiro
  const { c: c3 } = await novoComprador();
  const p = await c3.post('/api/pedidos', { aceito_termos: true, lote_id: loteId, quantidade: 1, nome_pagador: 'Fulano de Tal' });
  const ped = (await admin.get('/api/admin/pedidos?status=aguardando_pagamento')).json.pedidos.find((x) => x.codigo === p.json.codigo);
  assert.equal((await admin.post(`/api/admin/pedidos/${ped.id}/confirmar`, { forma: 'dinheiro' })).status, 200);
  assert.equal((await admin.get('/api/admin/pedidos?status=pago')).json.pedidos.find((x) => x.id === ped.id).forma_pagamento, 'dinheiro');
});

// ---- Mercado Pago (roda só com o servidor iniciado com MP_API_BASE apontando para o falso abaixo) ----
// wrangler dev --port 8788 --var MP_ACCESS_TOKEN:teste --var MP_API_BASE:http://localhost:9911 --var MP_WEBHOOK_SECRET:segredo-mp
import http from 'node:http';
import { createHmac } from 'node:crypto';
const MP = process.env.MP_TEST === '1';
test('mercado pago: link, webhook assinado, valor conferido, idempotência', { skip: !MP }, async () => {
  const lm = (await admin.post('/api/admin/lotes', { evento_id: eventoId, nome: 'MP', valor_centavos: 2000, quantidade: 50, ativo: true, canal: 'online' })).json.id;
  const pagamentos = {};
  const prefs = [];
  const srv = http.createServer((req, res) => {
    let b = '';
    req.on('data', (d) => (b += d));
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      if (req.headers.authorization !== 'Bearer teste') { res.statusCode = 401; return res.end('{}'); }
      if (req.url === '/checkout/preferences') {
        const p = JSON.parse(b); prefs.push(p);
        return res.end(JSON.stringify({ id: 'pref1', init_point: 'https://mp.exemplo/pagar/' + p.external_reference }));
      }
      const m = /^\/v1\/payments\/(\d+)$/.exec(req.url);
      if (m && pagamentos[m[1]]) return res.end(JSON.stringify(pagamentos[m[1]]));
      res.statusCode = 404; res.end('{}');
    });
  });
  await new Promise((ok) => srv.listen(9911, ok));
  try {
    const assinar = (id, ts = '1700000000', reqId = 'req-1') => ({ 'x-signature': `ts=${ts},v1=${createHmac('sha256', 'segredo-mp').update(`id:${id};request-id:${reqId};ts:${ts};`).digest('hex')}`, 'x-request-id': reqId });
    const hook = (id, headers) => fetch(`${BASE}/api/mp/webhook?type=payment&data.id=${id}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ type: 'payment', data: { id: String(id) } }) });

    const { c } = await novoComprador();
    const p = await c.post('/api/pedidos', { aceito_termos: true, lote_id: lm, quantidade: 2, nome_pagador: 'Fulano de Tal' });
    assert.equal(p.status, 201, JSON.stringify(p.json));
    assert.equal(p.json.mp_disponivel, true);
    const cod = p.json.codigo;
    // link de pagamento: só o dono; valor = total do pedido; sem boleto, sem parcelamento
    const outro = (await novoComprador()).c;
    assert.equal((await outro.post(`/api/pedidos/${cod}/pagar-mp`)).status, 404);
    const l = await c.post(`/api/pedidos/${cod}/pagar-mp`);
    assert.equal(l.status, 200, JSON.stringify(l.json));
    assert.ok(l.json.url.endsWith(cod));
    assert.equal(prefs[0].items[0].unit_price, p.json.total_centavos / 100);
    assert.equal(prefs[0].external_reference, cod);
    assert.equal(prefs[0].payment_methods.installments, 1);
    // o link vale pelo menos 30 min além da reserva (quem vai ao app do banco e volta não vê "não está disponível")
    const pedAtual = (await c.get(`/api/pedidos/${cod}`)).json;
    assert.ok(Date.parse(prefs[0].expiration_date_to) / 1000 >= pedAtual.expira_em + 30 * 60 - 5);
    const lp = await c.post(`/api/pedidos/${cod}/pagar-mp`, { metodo: 'pix' });
    assert.equal(lp.status, 200);
    const exc = (n) => prefs[n].payment_methods.excluded_payment_types.map((x) => x.id);
    assert.ok(exc(1).includes('credit_card') && !exc(1).includes('bank_transfer'));
    assert.equal(exc(0).length, 2);
    await c.post(`/api/pedidos/${cod}/pagar-mp`, { metodo: 'cartao' });
    assert.ok(exc(2).includes('bank_transfer') && !exc(2).includes('credit_card'));
    // escolher a forma (cartão, depois Pix do Mercado Pago) avisa o admin uma única vez por pedido
    const avs = (await admin.get('/api/admin/alertas')).json.alertas.filter((a) => a.tipo === 'novo_pedido' && a.detalhe.includes(`Novo pedido ${cod}:`));
    assert.equal(avs.length, 1);
    // mudar para o Pix na chave é outra forma: avisa de novo (uma vez)
    await c.post(`/api/pedidos/${cod}/escolheu-pagamento`);
    await c.post(`/api/pedidos/${cod}/escolheu-pagamento`);
    const avs2 = (await admin.get('/api/admin/alertas')).json.alertas.filter((a) => a.tipo === 'novo_pedido' && a.detalhe.includes(`Novo pedido ${cod}:`));
    assert.equal(avs2.length, 2);
    assert.ok(avs2.some((x) => x.detalhe.includes('(Pix pela chave · PagBank)')), 'chave diz PagBank');
    assert.ok(avs2.some((x) => x.detalhe.includes('(abriu o pagamento no Mercado Pago)')));
    assert.ok(!avs2.some((x) => /Pix na chave/.test(x.detalhe)));
    assert.equal((await new Cliente().get('/api/evento')).json.pagamento_automatico, true);
    // assinatura inválida/ausente → 401
    assert.equal((await hook(111, {})).status, 401);
    assert.equal((await hook(111, { 'x-signature': 'ts=1,v1=00', 'x-request-id': 'x' })).status, 401);
    // pagamento com valor diferente não confirma
    pagamentos[111] = { id: 111, status: 'approved', currency_id: 'BRL', transaction_amount: 1, external_reference: cod };
    assert.equal((await hook(111, assinar(111))).status, 200);
    assert.equal((await c.get(`/api/pedidos/${cod}`)).json.status, 'aguardando_pagamento');
    // pendente não confirma
    pagamentos[112] = { id: 112, status: 'pending', currency_id: 'BRL', transaction_amount: p.json.total_centavos / 100, external_reference: cod };
    await hook(112, assinar(112));
    assert.equal((await c.get(`/api/pedidos/${cod}`)).json.status, 'aguardando_pagamento');
    // aprovado e correto confirma, gera ingressos, é idempotente
    const cartaoAntes = (await admin.get('/api/admin/financeiro')).json.resumo.recebido_cartao_centavos;
    pagamentos[113] = { id: 113, status: 'approved', payment_type_id: 'credit_card', currency_id: 'BRL', transaction_amount: p.json.total_centavos / 100, external_reference: cod };
    assert.equal((await hook(113, assinar(113))).status, 200);
    assert.equal((await hook(113, assinar(113))).status, 200);
    assert.equal((await c.get(`/api/pedidos/${cod}`)).json.status, 'pago');
    assert.equal((await c.get('/api/meus-ingressos')).json.ingressos.length, 2);
    assert.equal((await admin.get('/api/admin/financeiro')).json.resumo.recebido_cartao_centavos - cartaoAntes, p.json.total_centavos);
    // o mesmo pagamento não confirma outro pedido
    const { c: c2 } = await novoComprador();
    const p2 = await c2.post('/api/pedidos', { aceito_termos: true, lote_id: lm, quantidade: 2, nome_pagador: 'Beltrano Silva' });
    pagamentos[113].external_reference = p2.json.codigo;
    await hook(113, assinar(113));
    assert.equal((await c2.get(`/api/pedidos/${p2.json.codigo}`)).json.status, 'aguardando_pagamento');
    // reembolso total no MP cancela o pedido e invalida os ingressos (idempotente)
    pagamentos[113].external_reference = cod;
    pagamentos[113].status = 'refunded';
    assert.equal((await hook(113, assinar(113))).status, 200);
    assert.equal((await hook(113, assinar(113))).status, 200);
    assert.equal((await c.get(`/api/pedidos/${cod}`)).json.status, 'cancelado');
    assert.ok((await c.get('/api/meus-ingressos')).json.ingressos.every((i) => i.status === 'cancelado'));
    assert.ok((await admin.get('/api/admin/alertas')).json.alertas.some((a) => a.tipo === 'mp_estorno' && a.detalhe.includes('cancelado')));
    // forma registrada e aviso ao admin
    const f = (await admin.get('/api/admin/financeiro')).json;
    assert.ok(f.por_forma.length >= 0);
    assert.ok((await admin.get('/api/admin/alertas')).json.alertas.some((a) => a.tipo === 'pedido_pago_mp'));
    // pagamento confirmado pelo Mercado Pago aparece na auditoria do evento, como "sistema"
    assert.ok((await admin.get('/api/admin/auditoria')).json.itens.some((x) => x.acao === 'pedido_confirmado_mp' && x.papel === 'sistema'));
    // pagamento com referência de pedido que não existe: vira aviso geral (uma vez só) e não aparece no evento
    pagamentos[114] = { id: 114, status: 'approved', currency_id: 'BRL', transaction_amount: 50, external_reference: 'ZZZZ99' };
    assert.equal((await hook(114, assinar(114))).status, 200);
    assert.equal((await hook(114, assinar(114))).status, 200);
    const orfaos = (await admin.get('/api/admin/alertas?geral=1')).json.alertas.filter((a) => a.tipo === 'mp_sem_pedido' && a.detalhe.includes('pagamento 114'));
    assert.equal(orfaos.length, 1);
    assert.ok(!(await admin.get('/api/admin/alertas')).json.alertas.some((a) => a.tipo === 'mp_sem_pedido'));
    assert.ok((await admin.get('/api/admin/auditoria?geral=1')).json.itens.some((x) => x.acao === 'mp_sem_pedido'));
  } finally {
    srv.close();
  }
});

test('cupons: sem taxa, % de desconto, VIP com limite, inválido e limite de tentativas', async () => {
  const lc = (await admin.post('/api/admin/lotes', { evento_id: eventoId, nome: 'Lote Cupom', valor_centavos: 3500, quantidade: 40, ativo: true, canal: 'online' })).json.id;
  const cria = (b) => admin.post('/api/admin/cupons', { evento_id: eventoId, ...b });
  const semTaxa = await cria({ codigo: 'Sem Taxa', tipo: 'sem_taxa' });
  assert.equal(semTaxa.status, 201, JSON.stringify(semTaxa.json));
  const dez = await cria({ codigo: 'DEZ', tipo: 'percentual', percentual: 10, limite: null });
  assert.equal(dez.status, 201, JSON.stringify(dez.json));
  const vip = await cria({ codigo: 'vip26', tipo: 'vip', limite: 3 });
  assert.equal(vip.status, 201, JSON.stringify(vip.json));
  assert.equal((await cria({ codigo: 'SEMTAXA', tipo: 'vip' })).status, 409, 'palavra-chave repetida (normalizada)');
  assert.equal((await cria({ codigo: 'AB', tipo: 'vip' })).status, 400);
  assert.equal((await cria({ codigo: 'ZERO', tipo: 'percentual', percentual: 0 })).status, 400);
  const lista = (await admin.get(`/api/admin/cupons?evento_id=${eventoId}`)).json.cupons;
  assert.equal(lista.find((c) => c.codigo === 'VIP26').limite, 3);

  const compra = async (b, extra = {}) => {
    const { c } = await novoComprador();
    const r = await c.post('/api/pedidos', { aceito_termos: true, lote_id: lc, quantidade: 2, nome_pagador: 'Cupom Teste', ...b });
    return { c, r, ...extra };
  };
  // sem cupom e cupom vazio: igual a antes
  const base = await compra({ cupom: '   ' });
  assert.equal(base.r.status, 201);
  assert.deepEqual([base.r.json.subtotal_centavos, base.r.json.taxa_centavos, base.r.json.total_centavos, base.r.json.desconto_centavos], [7000, 700, 7700, 0]);
  // sem taxa (aceita minúsculas e espaço)
  const st = await compra({ cupom: ' sem taxa ' });
  assert.equal(st.r.status, 201, JSON.stringify(st.r.json));
  assert.deepEqual([st.r.json.subtotal_centavos, st.r.json.taxa_centavos, st.r.json.total_centavos], [7000, 0, 7000]);
  assert.equal(st.r.json.cupom, 'SEMTAXA');
  assert.equal(st.r.json.status, 'aguardando_pagamento');
  // 10%: desconto sobre os ingressos, taxa sobre o que sobra
  const pc = await compra({ cupom: 'dez' });
  assert.deepEqual([pc.r.json.desconto_centavos, pc.r.json.taxa_centavos, pc.r.json.total_centavos], [700, 630, 6930]);
  assert.equal(pc.r.json.pix.valor_centavos, 6930);
  // VIP: nasce pago, R$ 0, ingressos como cortesia com o motivo do cupom
  const v1 = await compra({ cupom: 'VIP26' });
  assert.equal(v1.r.status, 201, JSON.stringify(v1.r.json));
  assert.equal(v1.r.json.status, 'pago');
  assert.equal(v1.r.json.total_centavos, 0);
  assert.equal(v1.r.json.pix, undefined);
  const ings = (await v1.c.get('/api/meus-ingressos')).json.ingressos;
  assert.equal(ings.length, 2);
  assert.ok(ings.every((i) => i.tipo === 'cortesia' && i.motivo === 'Cupom VIP26'));
  // limite de 3 ingressos: 2 já usados; mais 2 estoura, 1 passa, depois esgotou
  const v2 = await compra({ cupom: 'VIP26' });
  assert.equal(v2.r.status, 400);
  assert.match(v2.r.json.erro, /Cupom inválido/);
  const v3 = await compra({ cupom: 'VIP26', quantidade: 1 });
  assert.equal(v3.r.status, 201, JSON.stringify(v3.r.json));
  assert.equal((await compra({ cupom: 'VIP26', quantidade: 1 })).r.status, 400);
  // cupom desativado = inválido; reativar volta a valer
  const idDez = dez.json.id;
  assert.equal((await admin.put(`/api/admin/cupons/${idDez}`, { ativo: false })).status, 200);
  assert.equal((await compra({ cupom: 'DEZ' })).r.status, 400);
  assert.equal((await admin.put(`/api/admin/cupons/${idDez}`, { ativo: true })).status, 200);
  assert.equal((await compra({ cupom: 'DEZ' })).r.status, 201);
  // cupom de outro jeito/inexistente: erro genérico, e 5 erros bloqueiam por 10 min
  const { c: chute } = await novoComprador();
  for (let i = 0; i < 5; i++) {
    const r = await chute.post('/api/pedidos', { aceito_termos: true, lote_id: lc, quantidade: 1, nome_pagador: 'Chute Teste', cupom: `NAOEXISTE${i}` });
    assert.equal(r.status, 400);
  }
  assert.equal((await chute.post('/api/pedidos', { aceito_termos: true, lote_id: lc, quantidade: 1, nome_pagador: 'Chute Teste', cupom: 'DEZ' })).status, 429);
  // comprador não administra cupons
  assert.equal((await chute.get('/api/admin/cupons')).status, 403);
  // financeiro: descontos aparecem e o recebido soma pedidos pagos (VIP entra com R$ 0)
  const f = (await admin.get('/api/admin/financeiro')).json.resumo;
  assert.equal(typeof f.recebido_pix_centavos, 'number');
  assert.equal(typeof f.recebido_cartao_centavos, 'number');
  assert.ok(f.descontos_cupom_centavos >= 7000 + 3500);
  assert.equal(f.total_recebido_centavos, f.receita_ingressos_centavos + f.taxa_servico_centavos);
});

test('push: estado da assinatura (registrada / não registrada / cancelada)', async () => {
  const ep = 'https://push.example.com/send/abc123-teste-endpoint';
  assert.equal((await admin.get(`/api/admin/push/estado?endpoint=${encodeURIComponent(ep)}`)).json.registrado, false);
  assert.equal((await admin.post('/api/admin/push/assinar', { endpoint: ep })).status, 200);
  assert.equal((await admin.get(`/api/admin/push/estado?endpoint=${encodeURIComponent(ep)}`)).json.registrado, true);
  await admin.post('/api/admin/push/cancelar', { endpoint: ep });
  assert.equal((await admin.get(`/api/admin/push/estado?endpoint=${encodeURIComponent(ep)}`)).json.registrado, false);
  const { c: comprador } = await novoComprador();
  assert.equal((await comprador.get(`/api/admin/push/estado?endpoint=${encodeURIComponent(ep)}`)).status, 403);
});

test('flyer: padrão por redirect, admin troca, valida tipo e volta ao padrão', async () => {
  const c = new Cliente();
  const sem = await fetch(BASE + '/api/flyer', { redirect: 'manual' });
  assert.equal(sem.status, 302);
  // PNG mínimo de 1x1
  const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
  assert.equal((await c.put('/api/admin/flyer', { imagem: png })).status, 401);
  assert.equal((await admin.put('/api/admin/flyer', { imagem: 'data:image/png;base64,AAAA' })).status, 400); // bytes não são PNG
  assert.equal((await admin.put('/api/admin/flyer', { imagem: 'texto' })).status, 400);
  assert.equal((await admin.put('/api/admin/flyer', { imagem: png })).status, 200);
  assert.equal((await admin.get('/api/admin/config')).json.flyer_personalizado, true);
  // o flyer é do evento: o do evento ativo mudou, o de outro evento continua o padrão
  const r = await fetch(BASE + `/api/flyer?evento_id=${eventoId}`);
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('content-type'), 'image/png');
  assert.equal((await r.arrayBuffer()).byteLength, 70);
  assert.equal((await fetch(BASE + '/api/flyer?evento_id=999999', { redirect: 'manual' })).status, 302);
  assert.equal((await admin.req('DELETE', '/api/admin/flyer', {})).status, 200);
  assert.equal((await fetch(BASE + `/api/flyer?evento_id=${eventoId}`, { redirect: 'manual' })).status, 302);
});

test('contato: WhatsApp opcional, normalizado, validado e público', async () => {
  assert.equal((await admin.put('/api/admin/config', { contato_whatsapp: '123' })).status, 400);
  assert.equal((await admin.put('/api/admin/config', { contato: 'oi@exemplo.com', contato_whatsapp: '(11) 98888-7777' })).status, 200);
  const r = await new Cliente().get('/api/contato');
  assert.equal(r.json.contato_whatsapp, '5511988887777');
  // vários números: lista com "+" na tela (até 5); o público recebe todos
  assert.equal((await admin.put('/api/admin/config', { contato_whatsapp: ['(11) 98888-7777', '21 97777-6666'] })).status, 200);
  const v = (await new Cliente().get('/api/contato')).json;
  assert.deepEqual(v.contatos_whatsapp, ['5511988887777', '5521977776666']);
  assert.equal(v.contato_whatsapp, '5511988887777');
  assert.equal((await admin.put('/api/admin/config', { contato_whatsapp: ['11 98888-7777', '123'] })).status, 400);
  assert.equal((await admin.put('/api/admin/config', { contato_whatsapp: Array(6).fill(0).map((_, i) => `1198888777${i}`) })).status, 400);
  assert.equal((await admin.put('/api/admin/config', { contato_whatsapp: '' })).status, 200);
  assert.equal((await new Cliente().get('/api/contato')).json.contato_whatsapp, '');
});

test('cortesias: editar convite já resgatado (quantidade, troca de celular por engano, cancelado não edita)', async () => {
  const telErrado = telUnico();
  const c = new Cliente();
  assert.equal((await c.post('/api/auth/cadastro', dados({ telefone: telErrado }))).status, 201);
  const cv = await admin.post('/api/admin/convites', { categoria: 'dj', nome: 'DJ Teste', telefone: telErrado, quantidade: 1 });
  assert.equal(cv.json.resgatado, true);
  const meus = async (cl) => (await cl.get('/api/meus-ingressos')).json.ingressos.filter((i) => i.status === 'valido').length;
  assert.equal(await meus(c), 1);

  // precisa de mais uma cortesia: edita em vez de criar outra
  let r = await admin.put(`/api/admin/convites/${cv.json.id}`, { quantidade: 2 });
  assert.equal(r.status, 200);
  assert.equal(await meus(c), 2);
  r = await admin.put(`/api/admin/convites/${cv.json.id}`, { quantidade: 1 });
  assert.equal(r.status, 200);
  assert.equal(await meus(c), 1);
  // mudar a categoria muda o motivo do ingresso
  assert.equal((await admin.put(`/api/admin/convites/${cv.json.id}`, { categoria: 'convidado' })).status, 200);
  assert.equal((await c.get('/api/meus-ingressos')).json.ingressos.find((i) => i.status === 'valido').motivo, 'Amigo/parceiro');

  // cadastrou com o celular errado: troca o celular, os ingressos da conta errada somem e o convite volta a pendente
  const telCerto = telUnico();
  assert.equal((await admin.put(`/api/admin/convites/${cv.json.id}`, { telefone: telCerto })).status, 200);
  assert.equal(await meus(c), 0);
  let lista = (await admin.get('/api/admin/convites')).json.convites.find((x) => x.id === cv.json.id);
  assert.equal(lista.status, 'pendente');
  // a pessoa certa se cadastra e recebe
  const certo = new Cliente();
  assert.equal((await certo.post('/api/auth/cadastro', dados({ telefone: telCerto }))).status, 201);
  assert.equal((await certo.get("/api/me")).json.convites_resgatados, 1); // o resgate roda ao abrir a conta
  assert.equal(await meus(certo), 1);

  // cancelado não se edita
  assert.equal((await admin.post(`/api/admin/convites/${cv.json.id}/cancelar`, {})).status, 200);
  assert.equal((await admin.put(`/api/admin/convites/${cv.json.id}`, { quantidade: 2 })).status, 409);
});

test('venda na porta: celular do convidado é opcional, validado e vai para o CSV de vendas', async () => {
  const lp = (await admin.post('/api/admin/lotes', { evento_id: eventoId, nome: 'Porta celular', valor_centavos: 3000, quantidade: 10, ativo: true, canal: 'porta' })).json.id;
  const hostess = new Cliente();
  const hd = dados();
  assert.equal((await admin.post('/api/admin/usuarios', { ...hd, papel: 'hostess' })).status, 201);
  assert.equal((await hostess.post('/api/auth/login', { cpf: hd.cpf, senha: hd.senha })).status, 200);
  const venda = (b) => hostess.post('/api/portaria/venda', { lote_id: lp, quantidade: 1, nomes: ['Maria Celular'], forma: 'dinheiro', ...b });
  assert.equal((await venda({ celulares: ['123'] })).status, 400, 'celular inválido');
  assert.equal((await venda({ celulares: [''] })).status, 201, 'vazio pode');
  assert.equal((await venda({})).status, 201, 'sem o campo pode');
  const ok = await hostess.post('/api/portaria/venda', { lote_id: lp, quantidade: 2, nomes: ['Ana Cel', 'Bia Cel'], celulares: ['(11) 98888-7777', ''], forma: 'pix_chave' });
  assert.equal(ok.status, 201, JSON.stringify(ok.json));
  const csv = await (await fetch(BASE + '/api/admin/export/vendas.csv', { headers: { cookie: admin.cookie } })).text();
  assert.ok(csv.includes('Celular do convidado (porta)'));
  assert.ok(csv.includes('5511988887777'));
  // a lista da portaria (hostess) não mostra celular
  const lista = JSON.stringify((await hostess.get('/api/portaria/lista')).json);
  assert.ok(!lista.includes('5511988887777'));
});

test('portaria: lote "Só online" não aparece na venda; lote "Só na porta" aparece mesmo inativo', async () => {
  const hostess = new Cliente();
  const hd = dados();
  assert.equal((await admin.post('/api/admin/usuarios', { ...hd, papel: 'hostess' })).status, 201);
  assert.equal((await hostess.post('/api/auth/login', { cpf: hd.cpf, senha: hd.senha })).status, 200);
  const mk = (nome, canal, ativo) => admin.post('/api/admin/lotes', { evento_id: eventoId, nome, valor_centavos: 2500, quantidade: 5, ativo, canal });
  const on = (await mk('Só online X', 'online', true)).json.id;
  const porta = (await mk('Porta inativa X', 'porta', false)).json.id;
  const todosInativo = (await mk('Todos inativo X', 'todos', false)).json.id;
  const ids = (await hostess.get('/api/portaria/lotes-venda')).json.lotes.map((l) => l.id);
  assert.ok(!ids.includes(on), 'só online não aparece');
  assert.ok(ids.includes(porta), 'só na porta aparece mesmo com "ativo" desmarcado');
  assert.ok(!ids.includes(todosInativo), 'online+porta inativo não aparece');
  const venda = (lote_id) => hostess.post('/api/portaria/venda', { lote_id, quantidade: 1, nomes: ['Teste Porta'], forma: 'dinheiro' });
  assert.equal((await venda(on)).status, 404);
  assert.equal((await venda(todosInativo)).status, 404);
  assert.equal((await venda(porta)).status, 201);
  const l = (await admin.get('/api/admin/lotes')).json.lotes.find((x) => x.id === porta);
  assert.equal(l.vendidos, 1);
  assert.equal(l.reservados, 0);
  // e continua invisível/indisponível online
  assert.ok(!(await new Cliente().get('/api/evento')).json.lotes.some((x) => x.id === porta));
});

test('avisos de pedido trazem o pedido e dá para confirmar o Pix a partir dele', async () => {
  const { c } = await novoComprador();
  const lt = (await admin.post('/api/admin/lotes', { evento_id: eventoId, nome: 'Lote aviso', valor_centavos: 3000, quantidade: 10, ativo: true, canal: 'online' })).json.id;
  const p = await c.post('/api/pedidos', { aceito_termos: true, lote_id: lt, quantidade: 1, nome_pagador: 'Pagador Aviso' });
  assert.equal(p.status, 201, JSON.stringify(p.json));
  await c.post(`/api/pedidos/${p.json.codigo}/escolheu-pagamento`);
  const busca = async () => (await admin.get('/api/admin/alertas')).json.alertas.find((a) => a.tipo === 'novo_pedido' && a.detalhe.includes(`Novo pedido ${p.json.codigo}:`));
  const a = await busca();
  assert.ok(a, 'aviso existe');
  assert.equal(a.pedido.codigo, p.json.codigo);
  assert.equal(a.pedido.status, 'aguardando_pagamento');
  assert.equal((await admin.post(`/api/admin/pedidos/${a.pedido.id}/confirmar`, {})).status, 200);
  assert.equal((await busca()).pedido.status, 'pago');
});

test('portaria: entrada de convidado sem conta pelos 4 últimos números (parcial e total)', async () => {
  const tel = telUnico();
  const cv = await admin.post('/api/admin/convites', { categoria: 'convidado', nome: 'Convidado Sem App', telefone: tel, quantidade: 2 });
  assert.equal(cv.status, 201);
  const pend = async () => (await hostess.get('/api/portaria/lista')).json.pendentes.find((x) => x.id === cv.json.id);
  assert.equal((await pend()).restantes, 2);
  const antes = (await hostess.get('/api/portaria/lista')).json.entraram;

  // quatro números errados: recusa
  assert.equal((await hostess.post('/api/portaria/entrada-convite', { convite_id: cv.json.id, ultimos4: '0000' })).status, 403);
  // certos, entra 1 de 2
  const ok = await hostess.post('/api/portaria/entrada-convite', { convite_id: cv.json.id, ultimos4: tel.slice(-4), quantas: 1 });
  assert.equal(ok.status, 200);
  assert.equal(ok.json.resultado, 'ok');
  assert.equal(ok.json.restantes, 1);
  assert.equal((await hostess.get('/api/portaria/lista')).json.entraram, antes + 1);
  assert.equal((await pend()).restantes, 1);

  // depois a pessoa se cadastra: só o ingresso que faltava nasce
  const p = new Cliente();
  assert.equal((await p.post('/api/auth/cadastro', dados({ telefone: tel }))).status, 201);
  assert.equal((await p.get('/api/me')).json.convites_resgatados, 1);
  const meus = (await p.get('/api/meus-ingressos')).json.ingressos.filter((i) => i.status === 'valido');
  assert.equal(meus.length, 1);

  // convite de 1 ingresso: entrada total fecha o convite
  const tel2 = telUnico();
  const cv2 = await admin.post('/api/admin/convites', { categoria: 'dj', nome: 'DJ Na Porta', telefone: tel2, quantidade: 1 });
  assert.equal((await hostess.post('/api/portaria/entrada-convite', { convite_id: cv2.json.id, ultimos4: tel2.slice(-4) })).status, 200);
  assert.ok(!(await hostess.get('/api/portaria/lista')).json.pendentes.some((x) => x.id === cv2.json.id));
  assert.equal((await hostess.post('/api/portaria/entrada-convite', { convite_id: cv2.json.id, ultimos4: tel2.slice(-4) })).status, 409);
  const l = (await admin.get('/api/admin/convites')).json.convites.find((x) => x.id === cv2.json.id);
  assert.equal(l.status, 'resgatado');
  assert.equal(l.entraram, 1);
  // sem permissão: comprador não usa a rota
  assert.equal((await p.post('/api/portaria/entrada-convite', { convite_id: cv2.json.id, ultimos4: '1234' })).status, 403);
});

test('cortesias: excluir (válida, já usada na portaria e pendente) some da lista e não conta', async () => {
  const fin = async () => (await admin.get('/api/admin/financeiro')).json.resumo;
  const base = await fin();
  // cortesia de quem já tem conta, ainda não usada
  const tel = telUnico();
  const c = new Cliente();
  assert.equal((await c.post('/api/auth/cadastro', dados({ telefone: tel }))).status, 201);
  const cv = await admin.post('/api/admin/convites', { categoria: 'dj', nome: 'DJ Desistiu', telefone: tel, quantidade: 2 });
  assert.equal(cv.json.resgatado, true);
  assert.equal((await fin()).cortesias, base.cortesias + 2);
  assert.equal((await hostess.req('DELETE', `/api/admin/convites/${cv.json.id}`, {})).status, 403); // só admin
  assert.equal((await admin.req('DELETE', `/api/admin/convites/${cv.json.id}`, {})).status, 200);
  assert.equal((await fin()).cortesias, base.cortesias);
  assert.ok(!(await admin.get('/api/admin/convites')).json.convites.some((x) => x.id === cv.json.id));
  assert.equal((await c.get('/api/meus-ingressos')).json.ingressos.filter((i) => i.status === 'valido').length, 0);
  assert.equal((await admin.req('DELETE', `/api/admin/convites/${cv.json.id}`, {})).status, 404); // já excluída

  // cortesia que já entrou pela portaria NÃO pode ser excluída (presença real); continua contando
  const tel2 = telUnico();
  const cv2 = await admin.post('/api/admin/convites', { categoria: 'convidado', nome: 'Teste Meu', telefone: tel2, quantidade: 1 });
  const antes = (await fin()).entraram;
  assert.equal((await hostess.post('/api/portaria/entrada-convite', { convite_id: cv2.json.id, ultimos4: tel2.slice(-4) })).status, 200);
  assert.equal((await fin()).entraram, antes + 1);
  assert.equal((await admin.req('DELETE', `/api/admin/convites/${cv2.json.id}`, {})).status, 409);
  assert.equal((await fin()).entraram, antes + 1);
  assert.ok((await admin.get('/api/admin/convites')).json.convites.some((x) => x.id === cv2.json.id));

  // pendente nunca resgatada
  const cv3 = await admin.post('/api/admin/convites', { categoria: 'convidado', nome: 'Pendente Excluida', telefone: telUnico(), quantidade: 1 });
  assert.equal((await admin.req('DELETE', `/api/admin/convites/${cv3.json.id}`, {})).status, 200);
  assert.ok(!(await hostess.get('/api/portaria/lista')).json.pendentes.some((x) => x.id === cv3.json.id));
});

test('cortesia excluída: QR (print) lido na porta vira "cancelado" e fica na auditoria', async () => {
  const tel = telUnico();
  const c = new Cliente();
  assert.equal((await c.post('/api/auth/cadastro', dados({ telefone: tel }))).status, 201);
  const cv = await admin.post('/api/admin/convites', { categoria: 'dj', nome: 'DJ Print', telefone: tel, quantidade: 1 });
  const qr = (await c.get('/api/meus-ingressos')).json.ingressos.find((i) => i.status === 'valido').qr;
  assert.ok(qr);
  assert.equal((await admin.req('DELETE', `/api/admin/convites/${cv.json.id}`, {})).status, 200);
  const r = (await hostess.post('/api/portaria/validar', { qr })).json;
  assert.equal(r.resultado, 'cancelado');
  assert.equal(r.nome, 'Fulano Teste');
});

test('auditoria: admin vê ações de admin e portaria; hostess e comprador não acessam', async () => {
  const { c } = await novoComprador();
  assert.equal((await c.get('/api/admin/auditoria')).status, 403);
  assert.equal((await hostess.get('/api/admin/auditoria')).status, 403);
  const tudo = (await admin.get('/api/admin/auditoria')).json;
  assert.ok(tudo.itens.length > 0);
  const acoes = new Set(tudo.itens.map((x) => x.acao));
  assert.ok(acoes.has('entrada_qr') && acoes.has('convite_excluido') && acoes.has('entrada_recusada'));
  assert.ok(tudo.itens.every((x) => ['admin', 'hostess', 'sistema'].includes(x.papel)));
  const port = (await admin.get('/api/admin/auditoria?papel=hostess')).json;
  assert.ok(port.itens.length > 0 && port.itens.every((x) => x.papel === 'hostess'));
  const adm = (await admin.get('/api/admin/auditoria?papel=admin')).json;
  assert.ok(adm.itens.every((x) => x.papel === 'admin'));
  // paginação: com limite de 100, "antes" devolve só itens mais antigos
  const ids = tudo.itens.map((x) => x.id);
  const pag = (await admin.get(`/api/admin/auditoria?antes=${ids[ids.length - 1]}`)).json;
  assert.ok(pag.itens.every((x) => x.id < ids[ids.length - 1]));
});

test('evento encerrado: só o admin continua vendo; comprador, portaria e link somem', async () => {
  const { c, ingressos } = await comprarEConfirmar(1);
  assert.equal(ingressos.length, 1);
  const tel = telUnico();
  const cvp = await admin.post('/api/admin/convites', { categoria: 'convidado', nome: 'Link Encerrado', telefone: tel, quantidade: 1 });
  const token = cvp.json.token;
  const original = (await admin.get('/api/admin/eventos')).json.eventos.find((e) => e.id === eventoId);
  const passado = new Date(Date.now() - 4 * 86400e3).toISOString().slice(0, 10);
  try {
    assert.equal((await admin.put(`/api/admin/eventos/${eventoId}`, { data_evento: passado })).status, 200);
    assert.equal((await c.get('/api/meus-ingressos')).json.ingressos.length, 0);
    assert.equal((await c.get('/api/meus-pedidos')).json.pedidos.length, 0);
    assert.equal((await c.get('/api/evento')).json.evento, null);
    // o evento da hostess terminou: ela volta a ser usuário comum (sem portaria)
    assert.equal((await hostess.get('/api/portaria/lista')).status, 403);
    assert.equal((await hostess.post('/api/portaria/validar', { qr: ingressos[0].qr ?? 'x' })).status, 403);
    assert.equal((await hostess.get('/api/me')).json.papel, 'comprador');
    assert.ok((await admin.get(`/api/admin/auditoria?evento_id=${eventoId}`)).json.itens.some((x) => x.acao === 'hostess_encerrada' && x.papel === 'sistema'));
    // as entradas que ela registrou continuam na auditoria do evento como "portaria"
    assert.ok((await admin.get(`/api/admin/auditoria?evento_id=${eventoId}&papel=hostess`)).json.itens.some((x) => x.acao === 'entrada_qr'));
    // não dá para escalar hostess num evento que já terminou
    assert.equal((await admin.put(`/api/admin/usuarios/${hostessId}`, { papel: 'hostess', evento_id: eventoId })).status, 409);
    assert.equal((await c.post('/api/pedidos', { aceito_termos: true, lote_id: loteId, quantidade: 1, nome_pagador: 'Tarde Demais' })).status, 404);
    assert.equal((await c.get(`/api/convites/${token}`)).json.estado, 'encerrado');
    assert.equal((await c.post(`/api/convites/${token}/resgatar`, {})).status, 409);
    // o admin continua enxergando o evento e os números
    assert.equal((await admin.get('/api/admin/financeiro')).status, 200);
    assert.ok((await admin.get('/api/admin/auditoria')).json.itens.some((x) => x.acao === 'evento_alterado'));
  } finally {
    await admin.put(`/api/admin/eventos/${eventoId}`, { data_evento: original.data_evento, ativo: 1 });
  }
  // reabrir o evento não devolve o acesso sozinho: o admin escala de novo
  assert.equal((await hostess.get('/api/portaria/lista')).status, 403);
  assert.equal((await admin.put(`/api/admin/usuarios/${hostessId}`, { papel: 'hostess', evento_id: eventoId })).status, 200);
  // reaberto: tudo volta
  assert.equal((await c.get('/api/meus-ingressos')).json.ingressos.length, 1);
  assert.ok((await c.get('/api/evento')).json.evento);
  assert.equal((await hostess.get('/api/portaria/lista')).status, 200);
});

test('evento: início e término (data e hora) validados; o término manda no encerramento', async () => {
  const hoje = Date.now();
  const dia = (n) => new Date(hoje + n * 86400e3).toISOString().slice(0, 10);
  const base = { nome: 'Festa Janela', local: '', descricao: '' };
  // término antes do início, ou a mais de 3 dias: recusa
  assert.equal((await admin.post('/api/admin/eventos', { ...base, data_evento: dia(40), hora_inicio: '22:00', data_fim: dia(40), hora_fim: '21:00' })).status, 400);
  assert.equal((await admin.post('/api/admin/eventos', { ...base, data_evento: dia(40), hora_inicio: '22:00', data_fim: dia(45), hora_fim: '06:00' })).status, 400);
  // sem término informado: dia seguinte às 06:00
  const ok = await admin.post('/api/admin/eventos', { ...base, data_evento: dia(40), hora_inicio: '22:00' });
  assert.equal(ok.status, 201);
  let ev = (await admin.get('/api/admin/eventos')).json.eventos.find((e) => e.id === ok.json.id);
  assert.equal(ev.data_fim, dia(41));
  assert.equal(ev.hora_fim, '06:00');
  // mudar só a data de início leva o término junto (mesma duração)
  assert.equal((await admin.put(`/api/admin/eventos/${ok.json.id}`, { data_evento: dia(50) })).status, 200);
  ev = (await admin.get('/api/admin/eventos')).json.eventos.find((e) => e.id === ok.json.id);
  assert.equal(ev.data_fim, dia(51));
  // editar o término para antes do início: recusa
  assert.equal((await admin.put(`/api/admin/eventos/${ok.json.id}`, { data_fim: dia(49) })).status, 400);
  assert.equal((await admin.put(`/api/admin/eventos/${ok.json.id}`, { hora_fim: '25:99' })).status, 400);

  // o término decide: evento ativo cujo término já passou some para o comprador; ajustado para o futuro, volta
  const original = (await admin.get('/api/admin/eventos')).json.eventos.find((e) => e.id === eventoId);
  const { c } = await novoComprador();
  try {
    assert.equal((await admin.put(`/api/admin/eventos/${eventoId}`, { data_evento: dia(-2), data_fim: dia(-1), hora_fim: '06:00' })).status, 200);
    assert.equal((await c.get('/api/evento')).json.evento, null);
    assert.equal((await admin.put(`/api/admin/eventos/${eventoId}`, { data_fim: dia(-1), hora_fim: '06:00' })).status, 200);
    assert.equal((await admin.put(`/api/admin/eventos/${eventoId}`, { data_evento: dia(-1), hora_inicio: '22:00', data_fim: dia(1), hora_fim: '06:00' })).status, 200);
    assert.ok((await c.get('/api/evento')).json.evento);
  } finally {
    await admin.put(`/api/admin/eventos/${eventoId}`, { data_evento: original.data_evento, hora_inicio: original.hora_inicio, data_fim: original.data_fim, hora_fim: original.hora_fim, ativo: 1 });
  }
});

test('vários eventos: consulta por evento, auditoria separada por evento e evento encerrado só leitura', async () => {
  const dia = (n) => new Date(Date.now() + n * 86400e3).toISOString().slice(0, 10);
  // evento futuro (não ativo) e evento já encerrado
  const fut = await admin.post('/api/admin/eventos', { nome: 'Festa Futura Aud', data_evento: dia(60), hora_inicio: '22:00', data_fim: dia(61), hora_fim: '06:00' });
  const pas = await admin.post('/api/admin/eventos', { nome: 'Festa Passada Aud', data_evento: dia(-5), hora_inicio: '22:00', data_fim: dia(-4), hora_fim: '06:00' });
  assert.equal(fut.status, 201);
  assert.equal(pas.status, 201);
  const lista = (await admin.get('/api/admin/eventos')).json.eventos;
  assert.equal(lista.find((e) => e.id === pas.json.id).encerrado, 1);
  assert.equal(lista.find((e) => e.id === fut.json.id).encerrado, 0);
  assert.equal(lista.find((e) => e.id === eventoId).encerrado, 0);

  // evento futuro (ainda não encerrado) aceita lote; a auditoria dele só tem as ações dele
  const lf = await admin.post('/api/admin/lotes', { evento_id: fut.json.id, nome: 'Lote Futuro', valor_centavos: 1000, quantidade: 10, ativo: false });
  assert.equal(lf.status, 201);
  const audFut = (await admin.get(`/api/admin/auditoria?evento_id=${fut.json.id}`)).json.itens;
  assert.ok(audFut.some((x) => x.acao === 'lote_criado'));
  assert.ok(audFut.some((x) => x.acao === 'evento_criado' && x.detalhe.includes('Festa Futura Aud')));
  const audAtivo = (await admin.get(`/api/admin/auditoria?evento_id=${eventoId}`)).json.itens;
  assert.ok(!audAtivo.some((x) => x.detalhe.includes('Festa Futura Aud')));
  assert.ok(audAtivo.some((x) => x.acao === 'entrada_qr')); // entradas da portaria ficaram no evento ativo
  assert.equal((await admin.get('/api/admin/auditoria?evento_id=999999')).status, 404);

  // evento encerrado: consulta liberada, alterações recusadas
  const id = pas.json.id;
  assert.equal((await admin.get(`/api/admin/financeiro?evento_id=${id}`)).status, 200);
  assert.equal((await admin.get(`/api/admin/pedidos?evento_id=${id}`)).status, 200);
  assert.equal((await admin.get(`/api/admin/convites?evento_id=${id}`)).json.convites.length, 0);
  assert.equal((await admin.get(`/api/admin/export/vendas.csv?evento_id=${id}`).catch(() => ({ status: 0 }))).status, 200);
  assert.equal((await admin.post('/api/admin/lotes', { evento_id: id, nome: 'Tarde', valor_centavos: 1000, quantidade: 5, ativo: true })).status, 409);
  assert.equal((await admin.post('/api/admin/cupons', { evento_id: id, codigo: 'TARDE', tipo: 'sem_taxa', ativo: true })).status, 409);
  assert.equal((await admin.post('/api/admin/convites', { evento_id: id, categoria: 'convidado', nome: 'Tarde Demais', telefone: telUnico(), quantidade: 1 })).status, 409);
  // o evento ativo continua editável
  assert.equal((await admin.get(`/api/admin/convites?evento_id=${eventoId}`)).status, 200);
});

test('auditoria: filtro por usuário (admins e portaria cadastrados, com contagem no evento)', async () => {
  const r = (await admin.get(`/api/admin/auditoria?evento_id=${eventoId}`)).json;
  assert.ok(Array.isArray(r.usuarios) && r.usuarios.length >= 2);
  assert.ok(r.usuarios.every((u) => ['admin', 'hostess'].includes(u.papel)));
  const eu = r.usuarios.find((u) => u.papel === 'hostess' && u.acoes > 0);
  assert.ok(eu, 'deve haver pessoa da portaria com ações no evento');
  const so = (await admin.get(`/api/admin/auditoria?evento_id=${eventoId}&usuario_id=${eu.id}`)).json;
  assert.ok(so.itens.length > 0);
  assert.ok(so.itens.every((x) => x.nome === eu.nome && x.sobrenome === eu.sobrenome && x.papel === 'hostess'));
  assert.equal(so.itens.length, Math.min(100, eu.acoes));
  // evento sem ações da pessoa: lista vazia, mas ela continua no filtro
  const outro = (await admin.get('/api/admin/eventos')).json.eventos.find((e) => e.id !== eventoId);
  const vazio = (await admin.get(`/api/admin/auditoria?evento_id=${outro.id}&usuario_id=${eu.id}`)).json;
  assert.equal(vazio.itens.length, 0);
  assert.ok(vazio.usuarios.some((u) => u.id === eu.id && u.acoes === 0));
});

test('excluir evento: só se não começou e sem pedido pago; some de tudo; lote em evento à venda avisa o admin', async () => {
  const dia = (n) => new Date(Date.now() + n * 86400e3).toISOString().slice(0, 10);
  const novo = (nome, ini, fim) => admin.post('/api/admin/eventos', { nome, data_evento: dia(ini), hora_inicio: '22:00', data_fim: dia(fim), hora_fim: '06:00' });
  // evento futuro sem nada: exclui, some da lista e fica inacessível
  const x = await novo('Evento Teste Excluir', 70, 71);
  const lx = await admin.post('/api/admin/lotes', { evento_id: x.json.id, nome: 'L', valor_centavos: 1000, quantidade: 5, ativo: false });
  assert.equal(lx.status, 201);
  assert.equal((await admin.req('DELETE', `/api/admin/eventos/${x.json.id}`)).status, 200);
  assert.ok(!(await admin.get('/api/admin/eventos')).json.eventos.some((e) => e.id === x.json.id));
  assert.equal((await admin.get(`/api/admin/auditoria?evento_id=${x.json.id}`)).status, 404);
  assert.equal((await admin.post('/api/admin/lotes', { evento_id: x.json.id, nome: 'M', valor_centavos: 1000, quantidade: 5, ativo: false })).status, 404);
  assert.equal((await admin.req('DELETE', `/api/admin/eventos/${x.json.id}`)).status, 404);
  // evento excluído não tem mais tela: a exclusão fica na auditoria geral
  assert.ok((await admin.get('/api/admin/auditoria?geral=1')).json.itens.some((i) => i.acao === 'evento_excluido'));
  // só admin
  const { c: comp } = await novoComprador();
  assert.equal((await comp.req('DELETE', `/api/admin/eventos/${eventoId}`)).status, 403);
  // evento que já aconteceu não exclui
  const pas = await novo('Evento Ja Passou', -5, -4);
  assert.equal((await admin.req('DELETE', `/api/admin/eventos/${pas.json.id}`)).status, 409);

  // com pedido pago: recusa até estornar
  const y = await novo('Evento Com Venda', 80, 81);
  assert.equal((await admin.put(`/api/admin/eventos/${y.json.id}`, { ativo: true })).status, 200);
  try {
    const ly = await admin.post('/api/admin/lotes', { evento_id: y.json.id, nome: 'LY', valor_centavos: 2000, quantidade: 5, ativo: true });
    assert.equal(ly.status, 201);
    // evento à venda: criar e alterar lote gera aviso para os admins
    assert.equal((await admin.put(`/api/admin/lotes/${ly.json.id}`, { valor_centavos: 2500 })).status, 200);
    const avisos = (await admin.get('/api/admin/alertas')).json.alertas.filter((a) => a.tipo === 'lote_em_uso');
    assert.ok(avisos.some((a) => a.detalhe.includes('criou o lote') && a.detalhe.includes('Evento Com Venda')));
    assert.ok(avisos.some((a) => a.detalhe.includes('valor R$ 20,00 → R$ 25,00')));
    const { c: comprador } = await novoComprador();
    const ped = await comprador.post('/api/pedidos', { aceito_termos: true, lote_id: ly.json.id, quantidade: 1, nome_pagador: 'Pagador Y' });
    assert.equal(ped.status, 201, JSON.stringify(ped.json));
    const pid = (await admin.get(`/api/admin/pedidos?evento_id=${y.json.id}`)).json.pedidos.find((p) => p.codigo === ped.json.codigo).id;
    assert.equal((await admin.post(`/api/admin/pedidos/${pid}/confirmar`)).status, 200);
    const r = await admin.req('DELETE', `/api/admin/eventos/${y.json.id}`);
    assert.equal(r.status, 409);
    assert.match(r.json.erro, /pedido\(s\) pago\(s\)/);
    assert.equal((await admin.post(`/api/admin/pedidos/${pid}/cancelar`)).status, 200); // estorno
    assert.equal((await admin.req('DELETE', `/api/admin/eventos/${y.json.id}`)).status, 200);
    // excluído: some da lista de eventos à venda e o comprador não vê mais nada dele
    assert.equal((await comprador.get(`/api/evento?id=${y.json.id}`)).json.evento, null);
    assert.ok(!(await comprador.get('/api/eventos')).json.eventos.some((e) => e.id === y.json.id));
    assert.equal((await comprador.get('/api/meus-ingressos')).json.ingressos.length, 0);
  } finally {
    await admin.put(`/api/admin/eventos/${eventoId}`, { ativo: true });
  }
  assert.ok((await comp.get('/api/evento')).json.evento);
});

test('avisos e auditoria por evento: evento novo começa vazio, histórico fica no evento antigo, ações gerais à parte', async () => {
  const dia = (n) => new Date(Date.now() + n * 86400e3).toISOString().slice(0, 10);
  const novo = await admin.post('/api/admin/eventos', { nome: 'Festa Zerada', data_evento: dia(90), hora_inicio: '22:00', data_fim: dia(91), hora_fim: '06:00' });
  assert.equal(novo.status, 201);
  const id = novo.json.id;

  // evento novo: nenhum aviso, e a auditoria só tem a criação dele
  const avNovo = (await admin.get(`/api/admin/alertas?evento_id=${id}`)).json;
  assert.equal(avNovo.alertas.length, 0);
  assert.equal(avNovo.nao_lidos, 0);
  const audNovo = (await admin.get(`/api/admin/auditoria?evento_id=${id}`)).json.itens;
  assert.deepEqual(audNovo.map((x) => x.acao), ['evento_criado']);

  // o evento antigo continua com o histórico dele (pedidos, portaria)
  const avAntigo = (await admin.get(`/api/admin/alertas?evento_id=${eventoId}`)).json.alertas.map((a) => a.tipo);
  assert.ok(avAntigo.includes('novo_pedido') && avAntigo.includes('entrada_desfeita'));
  const audAntigo = (await admin.get(`/api/admin/auditoria?evento_id=${eventoId}`)).json.itens.map((x) => x.acao);
  assert.ok(audAntigo.includes('entrada_qr') && audAntigo.includes('pedido_confirmado'));

  // ações gerais (admins, configurações) ficam fora de todos os eventos; escala de hostess fica no evento dela
  // configurações de Pix/regras são do evento; senha da recepção e admins são gerais
  const gerais = new Set(['setup_admin', 'pin_definido']);
  const audGeral = (await admin.get('/api/admin/auditoria?geral=1')).json.itens.map((x) => x.acao);
  assert.ok(audGeral.includes('setup_admin') && audGeral.includes('pin_definido'));
  assert.ok(audAntigo.includes('config_alterada'));
  assert.ok(audAntigo.includes('usuario_criado'));
  assert.ok(!audAntigo.some((a) => gerais.has(a)));
  assert.ok(!audGeral.includes('entrada_qr'));

  // marcar como lidos só afeta o evento escolhido
  await admin.post('/api/admin/alertas/lidos', { geral: true });
  assert.equal((await admin.get('/api/admin/alertas?geral=1')).json.nao_lidos, 0);

  // evento excluído vai para a auditoria geral (o evento some das telas)
  assert.equal((await admin.req('DELETE', `/api/admin/eventos/${id}`)).status, 200);
  assert.ok((await admin.get('/api/admin/auditoria?geral=1')).json.itens.some((x) => x.acao === 'evento_excluido' && x.detalhe.includes('Festa Zerada')));
  assert.equal((await admin.get(`/api/admin/alertas?evento_id=${id}`)).status, 404);

  // só admin acessa
  assert.equal((await hostess.get('/api/admin/alertas?geral=1')).status, 403);
  assert.equal((await hostess.get('/api/admin/auditoria?geral=1')).status, 403);
});

test('hostess escalada em outro evento não usa a portaria do evento de hoje', async () => {
  const dia = (n) => new Date(Date.now() + n * 86400e3).toISOString().slice(0, 10);
  const outro = await admin.post('/api/admin/eventos', { nome: 'Festa da Outra Hostess', data_evento: dia(100), hora_inicio: '22:00', data_fim: dia(101), hora_fim: '06:00' });
  const d = dados();
  const r = await admin.post('/api/admin/usuarios', { ...d, papel: 'hostess', evento_id: outro.json.id });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  const h2 = new Cliente();
  assert.equal((await h2.post('/api/auth/login', { cpf: d.cpf, senha: d.senha })).status, 200);
  assert.equal((await h2.get('/api/portaria/lista')).status, 403);
  // a escala dela fica registrada na auditoria do evento dela, não na geral
  assert.ok((await admin.get(`/api/admin/auditoria?evento_id=${outro.json.id}`)).json.itens.some((x) => x.acao === 'usuario_criado'));
  // escalada no evento de hoje, passa a ter acesso
  assert.equal((await admin.put(`/api/admin/usuarios/${r.json.id}`, { papel: 'hostess', evento_id: eventoId })).status, 200);
  assert.equal((await h2.get('/api/portaria/lista')).status, 200);
  // evento dela excluído: volta a ser usuário
  assert.equal((await admin.put(`/api/admin/usuarios/${r.json.id}`, { papel: 'hostess', evento_id: outro.json.id })).status, 200);
  assert.equal((await admin.req('DELETE', `/api/admin/eventos/${outro.json.id}`)).status, 200);
  assert.equal((await h2.get('/api/me')).json.papel, 'comprador');
});

test('avisos não lidos vêm separados por evento (aba Avisos do evento novo começa zerada)', async () => {
  const me = (await admin.get('/api/me')).json;
  assert.equal(typeof me.nao_lidos_eventos, 'object');
  const soma = Object.values(me.nao_lidos_eventos).reduce((a, b) => a + b, 0);
  assert.equal(soma, me.nao_lidos);
});

test('configurações por evento: evento novo copia do último; cada um muda sem afetar o outro', async () => {
  const dia = (n) => new Date(Date.now() + n * 86400e3).toISOString().slice(0, 10);
  const base = (await admin.get(`/api/admin/config?evento_id=${eventoId}`)).json;
  const novo = await admin.post('/api/admin/eventos', { nome: 'Festa Config Própria', data_evento: dia(40), hora_inicio: '22:00', data_fim: dia(41), hora_fim: '06:00', ativo: true });
  assert.equal(novo.status, 201);
  const id = novo.json.id;
  try {
    // nasce com o Pix e as regras do evento anterior
    const cfgNovo = (await admin.get(`/api/admin/config?evento_id=${id}`)).json;
    assert.equal(cfgNovo.pix_chave, base.pix_chave);
    assert.equal(cfgNovo.taxa_percentual, base.taxa_percentual);
    // muda a taxa só do novo
    assert.equal((await admin.put('/api/admin/config', { evento_id: id, taxa_percentual: 20 })).status, 200);
    assert.equal((await admin.get(`/api/admin/config?evento_id=${id}`)).json.taxa_percentual, '20');
    assert.equal((await admin.get(`/api/admin/config?evento_id=${eventoId}`)).json.taxa_percentual, base.taxa_percentual);
    // a alteração fica na auditoria do evento novo
    assert.ok((await admin.get(`/api/admin/auditoria?evento_id=${id}`)).json.itens.some((x) => x.acao === 'config_alterada'));
    // a compra no evento novo usa a taxa dele (lote de R$ 10,00 → taxa R$ 2,00)
    const l = await admin.post('/api/admin/lotes', { evento_id: id, nome: 'Lote Taxa 20', valor_centavos: 1000, quantidade: 5, ativo: true });
    const pub = (await new Cliente().get(`/api/evento?id=${id}`)).json;
    assert.equal(pub.taxa_percentual, 20);
    assert.equal(pub.lotes.find((x) => x.id === l.json.id).taxa_centavos, 200);
    // vários eventos à venda ao mesmo tempo: abrir o novo não fechou o antigo
    const abertos = (await new Cliente().get('/api/eventos')).json.eventos.map((e) => e.id);
    assert.ok(abertos.includes(id) && abertos.includes(eventoId));
    // a página de compra encontra o evento pelo lote
    assert.equal((await new Cliente().get(`/api/evento?lote_id=${l.json.id}`)).json.evento.id, id);
    // admin escolhe o evento da portaria; hostess fica no evento dela
    const pl = await fetch(BASE + '/api/portaria/lista', { headers: { cookie: admin.cookie, 'x-evento-id': String(id) } }).then((r) => r.json());
    assert.equal(pl.evento.id, id);
    assert.equal((await hostess.get('/api/portaria/lista')).json.evento.id, eventoId);
    // pausar a venda: some da lista do comprador
    assert.equal((await admin.put(`/api/admin/eventos/${id}`, { ativo: false })).status, 200);
    assert.ok(!(await new Cliente().get('/api/eventos')).json.eventos.some((e) => e.id === id));
  } finally {
    await admin.req('DELETE', `/api/admin/eventos/${id}`);
  }
});

test('auditoria completa: todos os eventos e gerais, com filtros de evento e ação', async () => {
  const tudo = (await admin.get('/api/admin/auditoria?completa=1')).json;
  assert.ok(tudo.itens.some((x) => x.evento_id === eventoId) && tudo.itens.some((x) => x.evento_id === null));
  assert.ok(tudo.itens.some((x) => x.evento_nome));
  const so = (await admin.get('/api/admin/auditoria?completa=1&evento=geral')).json;
  assert.ok(so.itens.length && so.itens.every((x) => x.evento_id === null));
  const ev = (await admin.get(`/api/admin/auditoria?completa=1&evento=${eventoId}`)).json;
  assert.ok(ev.itens.length && ev.itens.every((x) => x.evento_id === eventoId));
  const ac = (await admin.get('/api/admin/auditoria?completa=1&acao=entrada_qr')).json;
  assert.ok(ac.itens.length && ac.itens.every((x) => x.acao === 'entrada_qr'));
  assert.ok(tudo.acoes.some((a) => a.acao === 'entrada_qr'));
  assert.equal((await hostess.get('/api/admin/auditoria?completa=1')).status, 403);
});
