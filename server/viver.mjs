/**
 * O robô que entra no Vivver e lê os pacientes de um setor.
 *
 * Cada pessoa entra com o PRÓPRIO usuário e senha do Vivver: o robô abre um
 * navegador separado para ela (um "contexto"), e é com esse login que lê os
 * prontuários. A senha é usada só no momento do login e não é guardada; os
 * dados dos pacientes ficam só na memória, enquanto a página está aberta.
 */
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import config from "./viver.config.mjs";

export function viverConfigurado() {
  return Boolean(process.env.VIVER_URL);
}

function urlCompleta(caminho) {
  const base = process.env.VIVER_URL;
  if (!caminho) return base;
  return new URL(caminho, base.endsWith("/") ? base : `${base}/`).toString();
}

export class SessaoExpirada extends Error {
  constructor() {
    super("Sua sessão no Vivver expirou. Entre de novo.");
  }
}

/** Sessão some depois de tanto tempo sem uso. */
const INATIVIDADE_MS = Number(process.env.SESSAO_INATIVIDADE_MIN ?? 120) * 60_000;
const sessoes = new Map();
let navegador = null;

async function abrirNavegador() {
  if (navegador?.isConnected()) return navegador;
  let chromium;
  try {
    ({ chromium } = await import("playwright"));
  } catch {
    throw new Error('O Playwright não está instalado. Rode "npm install" e "npm run viver:instalar-navegador".');
  }
  navegador = await chromium.launch({
    headless: process.env.VIVER_MOSTRAR_NAVEGADOR !== "1",
    // Opcional: usar um Chrome/Chromium já instalado em vez do baixado pelo Playwright.
    executablePath: process.env.VIVER_CHROMIUM || undefined,
  });
  return navegador;
}

export async function fecharNavegador() {
  for (const token of sessoes.keys()) await sair(token);
  await navegador?.close().catch(() => {});
  navegador = null;
}

/** Algo visível na página que bata com o seletor (ou nada). */
async function visivel(page, seletor, ms = 1500) {
  const el = page.locator(seletor).first();
  return (await el.isVisible({ timeout: ms }).catch(() => false)) ? el : null;
}

/**
 * Faz login no Vivver com o usuário e a senha da pessoa. Devolve o token da
 * sessão. O login do Vivver é em duas etapas (usuário, depois senha) e às
 * vezes começa por "Escolha uma conta".
 */
export async function entrar(usuario, senha) {
  const nav = await abrirNavegador();
  const contexto = await nav.newContext({
    locale: "pt-BR",
    timezoneId: "America/Sao_Paulo",
    // O Vivver pede a localização no login; responde com Macaé.
    geolocation: { latitude: -22.376, longitude: -41.787 },
    permissions: ["geolocation"],
    viewport: { width: 1400, height: 900 },
  });
  const page = await contexto.newPage();
  try {
    await page.goto(urlCompleta(config.login.url), { waitUntil: "domcontentloaded" });
    const outra = await visivel(page, 'text=/adicionar outra conta|login com outra conta/i');
    if (outra) await outra.click();

    let campoSenha = await visivel(page, 'input[type="password"]', 3000);
    if (!campoSenha) {
      const campoUsuario = await visivel(page, 'input[type="text"]:visible, input[type="email"]:visible, input:not([type]):visible', 8000);
      if (!campoUsuario) throw new Error("Não encontrei o campo de usuário na tela de login do Vivver.");
      await campoUsuario.fill(usuario);
      const seguir = await visivel(page, 'button:has-text("Próximo"), button:has-text("Continuar"), button:has-text("Avançar"), button:has-text("Entrar"), button[type="submit"]');
      if (seguir) await seguir.click(); else await campoUsuario.press("Enter");
      campoSenha = await visivel(page, 'input[type="password"]', 10000);
    } else {
      const campoUsuario = await visivel(page, 'input[type="text"]:visible, input[type="email"]:visible', 500);
      if (campoUsuario) await campoUsuario.fill(usuario);
    }
    if (!campoSenha) throw new Error("Usuário do Vivver não encontrado.");
    await campoSenha.fill(senha);
    const botao = await visivel(page, 'button:has-text("Entrar"), button[type="submit"], input[type="submit"]');
    if (botao) await botao.click(); else await campoSenha.press("Enter");

    const entrou = await page
      .waitForURL((u) => !/\/login/i.test(u.pathname), { timeout: 20000 })
      .then(() => true)
      .catch(() => false);
    if (!entrou) throw new Error("Usuário ou senha do Vivver não conferem.");
  } catch (erro) {
    await contexto.close().catch(() => {});
    throw erro;
  } finally {
    await page.close().catch(() => {});
  }
  const token = randomBytes(32).toString("base64url");
  sessoes.set(token, { contexto, usuario, ultimoUso: Date.now() });
  return token;
}

export async function sair(token) {
  const sessao = sessoes.get(token);
  sessoes.delete(token);
  await sessao?.contexto.close().catch(() => {});
}

/** A sessão desse token, ou null. Renova o prazo de inatividade. */
export function sessao(token) {
  const s = token ? sessoes.get(token) : undefined;
  if (!s) return null;
  s.ultimoUso = Date.now();
  return s;
}

setInterval(() => {
  for (const [token, s] of sessoes) if (Date.now() - s.ultimoUso > INATIVIDADE_MS) void sair(token);
}, 60_000).unref();

/** Abre uma página já logada; se o Vivver tiver derrubado a sessão, avisa. */
async function paginaLogada(s, url) {
  const page = await s.contexto.newPage();
  await page.goto(url, { waitUntil: "networkidle" });
  const voltouProLogin = await page.locator(config.login.senha).first().isVisible({ timeout: 1500 }).catch(() => false);
  if (voltouProLogin) {
    await page.close();
    throw new SessaoExpirada();
  }
  return page;
}

/** Para o modo explorar: uma página logada qualquer. */
export async function paginaInicial(s) {
  return paginaLogada(s, urlCompleta(config.login.url));
}

const LEITOR = readFileSync(fileURLToPath(new URL("./passagem-no-navegador.js", import.meta.url)), "utf8");
const CAIXA_BLOCO = 'select[name="lookup_name[painel_internacao[hos_inh_bloco_id]]"] ~ .select2-container';
const escapar = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Abre o Painel de Internação e fecha o aviso de consultorias, se aparecer. */
async function abrirPainel(s) {
  const page = await paginaLogada(s, urlCompleta("/inh/painel_internacao"));
  const ok = await visivel(page, '.modal.in button:has-text("OK"), .bootbox button:has-text("OK"), button:has-text("OK")', 3000);
  if (ok) await ok.click().catch(() => {});
  return page;
}

/** Os blocos que o login da pessoa enxerga no Painel de Internação. */
export async function listarSetores(s) {
  const page = await abrirPainel(s);
  try {
    await page.locator(CAIXA_BLOCO).first().click();
    await page.locator(".select2-container--open .select2-results__option").first().waitFor({ timeout: 15000 });
    await page.waitForTimeout(500);
    const nomes = await page.locator(".select2-container--open .select2-results__option").allInnerTexts();
    await page.keyboard.press("Escape");
    return [...new Set(nomes.map((n) => n.trim()).filter((n) => n && !/procurando|searching|nenhum|carregando|digite/i.test(n)))]
      .map((nome) => ({ id: nome, nome }));
  } finally {
    await page.close();
  }
}

/** Escolhe o bloco, pesquisa e roda o mesmo leitor da versão do Console. */
export async function lerPacientesDoSetor(s, bloco) {
  const page = await abrirPainel(s);
  try {
    await page.locator(CAIXA_BLOCO).first().click();
    const busca = await visivel(page, ".select2-container--open .select2-search__field", 2000);
    if (busca) await busca.fill(bloco.slice(0, 25));
    await page
      .locator(".select2-container--open .select2-results__option")
      .filter({ hasText: new RegExp(`^\\s*${escapar(bloco)}\\s*$`, "i") })
      .first()
      .click({ timeout: 15000 });

    const pesquisou = page.waitForResponse((r) => r.url().includes("atualizar_leitos.json"), { timeout: 45000 });
    await page.locator('button:has-text("Pesquisar"), a:has-text("Pesquisar")').first().click();
    await pesquisou;
    await page.waitForTimeout(1500);

    await page.evaluate("window.__PASSAGEM_SO_DADOS = true");
    const { pacientes, problemas } = await page.evaluate(LEITOR);
    if (problemas.length) console.warn(`[vivver] ${problemas.length} leituras com problema`);
    // Só o que a folha mostra — o nome completo nem chega a sair do robô.
    return pacientes.map((p) => ({
      leito: p.leito,
      nome: p.iniciais,
      idade: p.idade == null ? "" : String(p.idade),
      dataInternacao: p.di,
      diagnostico: p.diagnostico,
      comorbidades: "",
      alergias: "",
      dispositivos: p.dispositivos,
      curativos: p.curativos,
      antibioticos: p.atb,
      culturas: [],
      pendencias: p.pendencias,
      intercorrencias: p.intercorrencias,
      observacoes: [p.isolamento ? "ISOLAMENTO" : "", ...p.problemas].filter(Boolean).join(" · "),
    }));
  } finally {
    await page.close();
  }
}
