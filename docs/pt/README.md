# Brazilian Portuguese docs

The Brazilian Portuguese translation of the e2e docs. The site serves each page here at
`/docs/pt/<path>`; a page without a translation shows the English page with a
notice. English stays the source of truth.

This translation is best effort. English changes don't wait for it, so a page
here can lag behind its English page until someone who reads Portuguese updates
it. `pnpm docs:check` warns about every page whose outline or code differs
from English, and about every tab or group label missing from `navigation.json`
or no longer in `docs/docs.json`; it does not detect a change to the prose or
to a label's text.

## Layout

- `docs/pt/<path>.mdx` translates `docs/<path>.mdx`: same path, same file name.
- `navigation.json` holds the Brazilian Portuguese labels for every tab and group in
  `docs/docs.json` (`tabs`, `groups`), keyed by the English label. The navigation order and
  pages come from `docs/docs.json`; there is no second navigation to keep in
  sync.
- Images, snippets, and `docs/examples/` are shared with the English pages.

## Updating a translation

1. Translate the text: prose, frontmatter `title`, `description`, and
   `sidebarTitle`, and the human-readable attributes of components (`title`
   on `<Card>`, `<Accordion>`, `<Tab>`, `<Step>`, the text of `<Note>`,
   `<Warning>`, `<Tip>`).
2. Keep the outline: the same headings at the same levels in the same order,
   the same `<Tab>` and `<Accordion>` elements in the same order, and every
   `id="..."`. The site gives a translated heading the English heading's id
   by position, so links and the language switcher land on the same section.
   `pnpm docs:check` (`scripts/check-docs-translations.ts`) warns when the
   outline drifts.
3. Leave code alone: code blocks, inline code, fence titles, URLs, link
   targets and their `#anchors` stay exactly as on the English page.
   `pnpm docs:check` warns when a code block differs. Links
   stay docs-root relative (`/quickstart#install`); the site points them at
   the Brazilian Portuguese pages.
4. Snippet imports sit one folder deeper: `./snippets/x.jsx` becomes
   `../snippets/x.jsx`, and on a nested page `../snippets/x.jsx` becomes
   `../../snippets/x.jsx`.

When you update a page, bring its outline, code, and labels in line with the
English page, including changes English made since. An English placeholder
heading is fine until someone translates it; deleting the translated page
falls back to English. When an English page moves or is deleted, its
translation moves or goes with it in the same change.

## Style

- Plain, direct technical Brazilian Portuguese. Address the reader as
  *você*, never *tu* or *o senhor*. Prefer the active voice and short
  sentences, the way the English pages read.
- Sentence-case headings and titles: capitalize only the first word and
  proper names (`Início rápido`, `Conceitos principais`).
- Use Brazilian spelling and vocabulary (*arquivo*, *tela*, *usuário*,
  *aplicativo* or *app*), not European Portuguese (*ficheiro*, *ecrã*,
  *utilizador*, *aplicação*).
- Use curly double quotes (“ ”) for quotes in prose. Inline code and literal
  UI labels keep their own formatting.
- Keep product, package, and API names in English: e2e, Playwright,
  `@e2e-dev/web`, MCP, CI, GitHub Actions. Keep literal CLI option labels
  such as **Skip for now** unchanged so readers can find them in the terminal.
- Keep a term in English where Brazilian developers use the English word
  (*runner*, *fixture*, *worker*, *engine*, *pull request*, *prompt*).
  Don't italicize these loanwords. The glossary says which terms stay in
  English and which grammatical gender they take.
- Use the glossary consistently. Translate prose in exported prompt strings,
  but keep their commands, code, and URLs unchanged. Code inside fenced
  blocks stays unchanged, including comments and prompt strings.

| English | Portuguese |
| --- | --- |
| test, test suite | teste, suíte de testes |
| setup test (`test.setup`) | teste de preparação |
| blocked (verdict / status) | bloqueado |
| schema | schema (keep in English, o schema) |
| agent, agentic | agente, agêntico |
| deterministic | determinístico |
| engine | engine (keep in English, a engine) |
| runner | runner (keep in English, o runner) |
| fixture | fixture (keep in English, a fixture) |
| locator | localizador |
| step | passo |
| assertion | asserção |
| target | alvo |
| goal, atomic goal | objetivo, objetivo atômico |
| replay cache | cache de replay |
| replay (noun), to replay | replay, reproduzir |
| recording, to record | gravação, gravar |
| executor | executor |
| provider | provedor |
| hosted browser | navegador hospedado |
| device | dispositivo |
| worker | worker (keep in English, o worker) |
| retry | nova tentativa (verb: tentar novamente) |
| report, reporter | relatório, reporter (keep in English, o reporter) |
| secret | segredo |
| session | sessão |
| judge | juiz (o modelo juiz) |
| verdict | veredito |
| decision model | modelo de decisão |
| coding agent | agente de código |
| skill | skill (keep in English, a skill) |
| bug bash | bug bash (keep in English) |
| charter (an `e2e explore` goal) | charter (keep in English, o charter) |
| visual testing | teste visual |
| self-healing | autocorreção |
| pull request | pull request (keep in English, o pull request, PR) |
| config, configuration | configuração |
| screenshot | captura de tela |
| match (a locator), exactly-one rule | correspondência, regra de correspondência única |
| actionable, actionability | acionável, acionabilidade |
| scroll (noun), scroll container | rolagem, contêiner de rolagem |
| offset | deslocamento |
| drag (noun) | arrasto |
| modifier (a key) | modificador |
| editing host | host de edição |
| fold (reruns into a report) | incorporar, incorporação |
| run header, summary rows | cabeçalho da execução, linhas de resumo |
| trace page | página de trace |
| semantic tree | árvore semântica |
| flaky, flaky test | instável, teste instável |
| harness | harness (keep in English, o harness) |
| hosted attempt (`openHost`), one-shot attempt | tentativa hospedada, tentativa avulsa |
| policy denial | negação de política |
| transport, manifest (engine protocol) | transporte, manifesto |
| signal (engine protocol) | sinal |
| outbound connection | conexão de saída |
| crash reporting | envio de relatórios de crash |
| simulator, emulator | simulador, emulador (simulador iOS, emulador Android) |
| real device | dispositivo real |
| lease (a device or browser) | reserva, reservar (`DeviceLease` in code) |
| boot, booted | boot (fazer o boot), inicializado |
| tap, swipe | toque (tocar), gesto de deslizar |
| phone (a connected device) | aparelho (aparelhos conectados), celular |
| press (a hardware button) | pressionar, botão físico |
| lock, unlock (the screen), lock screen | bloquear, desbloquear, tela de bloqueio |
| shake | sacudir |
| warm-up (devices) | aquecimento |
| pinned app, fresh launch | app fixado, nova inicialização |
| home screen | tela inicial |
| logical pixels | pixels lógicos |
| stop (a recording) | encerrar, encerramento |
| shorthand (`request.get`) | atalho |
| trace | trace (keep in English, o trace) |
| engine protocol, engine server | protocolo de engine, servidor de engine |
| contributed fixture | fixture contribuída (a engine fornece a fixture) |
| crash report | relatório de travamento (crash report) |
| stop reason (a replay) | motivo de interrupção |
| fleet (telemetry) | frota |
| main process (Electron) | processo principal |
| packaged app, unsigned build | app empacotado, build sem assinatura |
| file chooser | diálogo de escolha de arquivos |
| splash screen | tela de abertura |
| artifact | artefato |
| matcher | matcher (keep in English, o matcher) |
| soft assertion, soft failure | asserção suave, falha suave |
| asymmetric matcher | matcher assimétrico |
| poll (`expect.poll`) | fazer polling, polling |
| try (one run of a `toPass` block) | rodada |
| sample (a polled value) | amostra |
| held test (paused at a step) | teste pausado |
| attach, detach (an MCP session) | conectar, se desconectar |
| plaintext | texto puro |
| decimal and thousands separators | vírgula decimal, ponto de milhar (59,996; 8.192) |
| timeout | tempo limite (`timeout` in code) |
| headless, headed | headless, headed (keep in English; in a screen-reader `aria-label`, write "com interface visível" for headed) |
| sign in, sign out | entrar (fazer login), sair (fazer logout) |
| subscription | assinatura |
| prompt | prompt (keep in English, o prompt) |
| API key | chave de API |
| credential | credencial |
| authentication | autenticação |
| selector | seletor |
| role (accessibility) | papel, papéis (`getByRole` in code) |
| placeholder | placeholder (keep in English, o placeholder) |
| endpoint | endpoint (keep in English, o endpoint) |
| hook | hook (keep in English, o hook) |
| scope | escopo |
| snapshot | snapshot (keep in English, o snapshot) |
| checkpoint | checkpoint (keep in English, o checkpoint) |
| dependency | dependência |
| end-to-end testing | testes end-to-end |
| web, mobile | web, mobile |
| app under test | app em teste |
| continuous integration | integração contínua (CI) |
| deploy, build, commit | deploy, build, commit (keep in English) |
| run (noun), to run | execução, rodar |
| attempt | tentativa |
| live session | sessão ao vivo |
| statement (what an assertion checks) | afirmação |
| redact | ocultar |
| strict cache mode | modo de cache estrito |
| dev server | servidor de desenvolvimento |
| setup (what `init` sets up) | configuração |
| staging | staging (keep in English) |
| job, workflow | job, workflow (keep in English, o job, o workflow) |
| viewport | viewport (keep in English, o viewport) |
| origin, cross-origin | origem, de origem cruzada |
| route (network), fulfill, abort | rota, responder, abortar |
| predicate, trigger (a `waitFor*` callback) | predicado, gatilho |
| accessor (`surfaceOf`) | acessor |
| dismiss (a dialog) | dispensar |
| wildcard | curinga |
| persistent context (a browser's) | contexto persistente |
| init script | script de inicialização |
| container | contêiner |
| error class (`category` values) | classe de erro (the class names stay in English) |
| first-party (a package) | oficial |
| Next (closing section heading) | Próximos passos |
| MCP | MCP (keep in English) |
| CI | CI (keep in English, a CI) |
| SDK | SDK (keep in English) |
| CLI | CLI (keep in English) |
| API | API (keep in English) |
| UI | UI (keep in English, a UI) |
| finding (from `explore` or a bug bash) | achado |
| explore session, explorer, planner | sessão de explore, explorador, planejador |
| repro test | teste de reprodução |
| persona | persona (a persona) |
| pin (an agent) | fixar (agentes fixados) |
| extended thinking | raciocínio estendido |
| forced tool use | uso forçado de ferramentas |
| Mac app | app para Mac |
| custom executor | executor personalizado |
| step executor | executor de passos |
| test filter, decision filter | filtro de testes, filtro de decisão |
| setup file | arquivo de preparação |
| priority band | faixa de prioridade |
| merge base | base de merge |
| key window (macOS) | key window (keep in English, a key window) |
| device farm | fazenda de dispositivos |
| macOS settings and menu labels | the pt-BR macOS names (Ajustes do Sistema, Privacidade e Segurança) |
| budget (steps, model calls, time) | orçamento |
| seeded data | dados pré-carregados (pré-carregar) |
| signed in, start signed in | autenticado, com o login feito |
| handle (a `Secret`) | referência |
| one-time code | código de uso único |
| fill (noun) | preenchimento |
| override (a value per run) | substituição |
| vault | cofre de segredos |
| collection error | erro de coleta |
| exit code, exits N | código de saída, sai com código N |
| stdout, stderr | stdout, stderr (keep in English, o stdout) |
| usage error | erro de uso |
| scaffold (a project) | criar a estrutura (de um projeto) |
| wizard (`e2e init`), its prompts | assistente, perguntas |
| stored login | login salvo |
| positional argument | argumento posicional |
| bare (flag, name, pattern; a value on its own) | sem valor (flag), simples (nome, padrão); sozinho (um `StepExecutor` sozinho) |
| dry run (`e2e list`) | execução simulada |
| watch mode | modo watch |
| serial group | grupo serial |
| deadline | prazo |
| teardown (a fixture) | desmontagem |
| digest | digest (keep in English, o digest) |
| safe integer, code point | inteiro seguro, ponto de código |
| symlink | link simbólico |
| version range, prerelease | intervalo, versão de pré-lançamento |
| registry, dist-tag | registry, dist-tag (keep in English, o registry, a dist-tag) |
| opt in, opt out | ativação, desativação |
| wins (over another value) | prevalece |
| built-in fixture | fixture embutida |
| skip (noun), skip reason | pulo, motivo do pulo (pular, pulado) |
| expected failure, unexpected pass | falha esperada, sucesso inesperado |
| row (`test.each`) | linha |
| lazy (acquired on demand) | sob demanda |
| truthy, falsy | truthy, falsy (keep in English) |
| observation (a screen read) | observação |
| evidence (sent to the judge) | evidências |
| repair round | rodada de reparo |
| windowed list | lista virtualizada |
| stored screenshot | captura de tela armazenada |
| the agent takes over | o agente assume |
| cache miss | cache miss (keep in English, o cache miss) |
| evict (a cache entry) | remover |
| store (`cache.store`) | armazenamento |
| stale | desatualizado |
| gap (an action the cache can't replay) | lacuna (`gap` in code) |
| engine spec (`defineEngine`) | especificação (da engine) |
| handle (`EngineHandle`), factory | handle, factory (keep in English, o handle, a factory) |
| capability (an engine's) | capability (keep in English, a capability) |
| capability group (a handle's members that come as a set) | grupo de capabilities |
| narrow (a type, on `context.platform`) | restringir (o tipo) |
| retryable (an error code) | que permite nova tentativa |
| drive (an app or device) | controlar |
| steering (hooks, methods) | de controle (hooks de controle) |
| surface (under test) | superfície |
| withheld (pixels) | retido |
| semantic capture | captura semântica |
| dispose, disposal | descartar, descarte |
| label (text on a control) | rótulo |
| edge case | caso de borda |
| checkout (a git working copy) | checkout (keep in English, o checkout) |
| working tree | árvore de trabalho |
| serve (a model a plan or key offers) | disponibilizar |
| built-in agent | agente embutido |
| judgment (`assert`, `waitFor`, `extract`) | julgamento |
| gate (`minProbability`, `minConfidence`) | limiar |
| gate (a merge or a release in CI) | bloquear; liberar ou bloquear (a release, feminine) |
| decide call, text call | chamada de decisão, chamada de texto |
| completion check | verificação de conclusão |
| tool call, forced tool choice | chamada de ferramenta, escolha de ferramenta forçada |
| system prompt | prompt de sistema |
| thinking (a model's reasoning) | raciocínio |
| fallback (model) | fallback (keep in English, o fallback) |
| self-hosted | auto-hospedado |
| zero data retention | retenção zero de dados |
| device code | código de dispositivo |
| token refresh, refresh token | renovação do token, refresh token (keep in English) |
| vendor | fornecedor |
| on-screen keyboard | teclado virtual |
| drawn (content the tree doesn't show) | desenhado |
| port (a config or a test), migration guide | portar (porte, portado), guia de migração |
| spec (a test file) | spec (keep in English, a spec) |
| flow (a Maestro or Selenium test) | fluxo |
| stream (a request, response, or upload body) | stream (keep in English, o stream; never "fluxo") |
| step budget | orçamento de passos |
| page object | page object (keep in English, o page object) |
| capabilities (Appium) | capabilities (keep in English, as capabilities) |
| command chain (Cypress) | cadeia de comandos |
| workaround | alternativa |
| roadmap | roadmap (keep in English, o roadmap) |
| What e2e doesn't have yet: Planned, Not yet, Not planned | O que o e2e ainda não tem: Planejado, Ainda não, Não planejado |
| Use today, Use instead (migration table columns) | Use hoje, Use em vez disso |
| match (noun), to match | correspondência, corresponder |
| query (a `screen` query) | consulta |
| scripted (selectors, taps) | roteirizado |
| launch (an app), launch arguments | iniciar, inicialização; argumentos de inicialização |
| runtime permission | permissão de tempo de execução |
| wizard, checkout (a purchase flow) | assistente passo a passo, finalização de compra |
| retire (an old test) | aposentar |
| request, response, header (HTTP) | requisição, resposta, cabeçalho |
| handler, stub | handler, stub (keep in English, o handler, o stub) |
| case-sensitive, case-insensitive | diferencia maiúsculas de minúsculas, sem diferenciar maiúsculas de minúsculas |
| step (a CI YAML step) | step (keep in English, o step); an e2e test step stays passo |
| pipeline, merge request | pipeline, merge request (keep in English, o pipeline, o merge request) |
| runner (a CI machine), self-managed runner, runner image | runner (o runner), runner autogerenciado, imagem do runner |
| matrix (a CI matrix) | matriz (jobs em matriz) |
| job summary | resumo do job |
| rerun | reexecução |
| first pass (the run a rerun completes) | primeira rodada |
| preview deployment, production deployment | deploy de preview, deploy de produção |
| trigger (a build or workflow), fire (an event) | acionar, disparar |
| action (a GitHub Actions action) | action (keep in English, a action) |
| lockfile | lockfile (keep in English, o lockfile) |
| package manager | gerenciador de pacotes |
| bare React Native | React Native puro |
| build profile | perfil de build |
| environment variable, masked | variável de ambiente, mascarada |
| rate limit | limite de taxa |
| template | template (keep in English, o template) |
| warm browser | navegador aquecido |
| device provider, browser provider | provedor de dispositivos, provedor de navegadores |
| worker slot | slot de worker |
| email, inbox | e-mail, caixa de entrada |
| slot (an inbox under a plan's cap) | vaga (vagas livres) |
| quota (an email provider's) | cota |
| bounce, spam report (an email) | devolução (bounce), denúncia de spam |
| team (a Resend team) | equipe |
| scope (`'attempt'`, `'worker'`) | escopo por tentativa, escopo por worker (where English names the value in code, keep it: escopo `'attempt'`) |
| release (a lease or device) | liberar, liberação |
| live view | visualização ao vivo |
| registration (an MCP server) | registro (o registro do servidor MCP) |
| trusted (a Codex project) | marcado como confiável |
| orphan (a lease a dead worker left) | reserva órfã |
| consequential action (WebMCP) | ação com consequências |
| stop at (a closed shadow root) | não atravessar |
| abort signal | sinal de aborto |
| factory form | forma de factory |
| mixed in (agent steps among locator steps) | intercalados |
| cloud browser | navegador em nuvem |
| sandbox | sandbox (keep in English, o sandbox) |
| tunnel | túnel |
| daemon | daemon (keep in English, o daemon) |
| user-data directory (Electron) | diretório de dados do usuário |
| local file boundary | fronteira de arquivos locais |
| menu accelerator | acelerador de menu |
| guest page (`<webview>`) | página convidada |
| window chrome (Close, Minimize, Zoom) | os botões da janela (Fechar, Minimizar, Zoom) |
| key grammar (`press`) | gramática de teclas |
| quit (the app on its own; the engine quits it) | se encerrar (o app se encerrou); encerrar (a engine encerra o app) |
| contract member (a capability table) | membro do contrato |
| enabled, disabled (a control) | habilitado, desabilitado (`ativo` is for the active window) |
| crashed, died (a worker or run) | que caiu, cair |
| killed (the runner) | encerrado à força |
| override (a fixture, with `test.extend`) | sobrescrita (`substituição` is for a value replaced per run) |
| held (a device another session holds) | deter (outra sessão detém o dispositivo) |
| file name stem | radical do nome do arquivo |
| cover display (a foldable) | tela externa |
| nearby matches (a failed locator) | correspondências próximas |
| deprecated | obsoleto |
| Field, Description (table headers) | Campo, Descrição |
| idle timeout | tempo limite de inatividade |
| layout engine | motor de layout (not engine, which names an e2e engine) |
| below the fold | abaixo da dobra |
| port reverse | redirecionamento reverso de portas |
| dashboard | dashboard (keep in English, o dashboard) |
| step (a numbered how-to step, not a test step) | etapa |
| slice (of a migration) | fatia |
| AI model, AI agent | modelo de IA, agente de IA |
| visual regression testing | testes de regressão visual |
| merge (reports, `e2e merge-reports`) | mesclar, mesclagem (relatório mesclado) |
| folded report (`report-with-reruns.json`) | relatório combinado |
| service (`services`) | serviço |
| workspace (pnpm, Yarn) | workspace (keep in English, o workspace) |
| helper (a test helper) | função auxiliar |
| step boundary | fronteira de passo |
| hide (a model, a key) | esconder (`ocultar` is for redact) |
| async generator, yield | gerador assíncrono, fazer yield |
| plain object | objeto simples |
| query engine (browser) | motor de consultas |
| display server | servidor gráfico |
| owner (`aria-owns`) | elemento dono |
| negative assertion | asserção negativa |
| toggle button | botão de alternância |
| model transcript | transcrição do modelo |
| viewer (step mode `s`, `l`) | visualizador |
| JSON-safe | seguro para JSON |
| mutating (a tool or call) | que altera o estado |
| file store (replay cache) | armazenamento em arquivos |
| storage (`context.storage`) | armazenamento |
| clipboard | área de transferência |
| status item (macOS menu bar) | item de status |
| failure recap | resumo da falha |
| best-effort | com o melhor esforço |
| tool pack | pacote de ferramentas |
| end (an app, `closeApp`; no quit handlers run) | finalizar (`encerrar` stays for quit) |
| variable group (Codemagic) | grupo de variáveis |
| clip (a screenshot region) | recorte (recortar) |
| fold (repeated `observe` lines) | agrupar (agrupamento) |
| drop (drag and drop) | soltura (ponto de soltura) |
| virtual desktop (Windows) | área de trabalho virtual |
| context (a test's `context`), second user | contexto, segundo usuário |
| screen (a tab or window of a `context`), active screen | tela, tela ativa |
| attach (to a desktop app you already have open) | se conectar a (a cópia conectada) |
| sibling (an engine's `sibling()`), members | sibling (keep in English), membros |
| digital twin (an API emulator) | gêmeo digital |
| deprecated from X, removed no earlier than | obsoleto a partir do X, será removido não antes de |
| locale (`device.setLocale`) | localidade |
| frame (a window's next frame) | quadro |
| system load | carga do sistema |
| outline (macOS list control) | lista hierárquica (outline) |
| cached run (a step replayed with its read-only tool calls) | execução em cache |
| read-only (a tool) | somente leitura |
| UI testing target (Xcode) | target de testes de UI (o alvo do e2e continua “alvo”) |
| menu bar | barra de menus |
| provision (an engine's `provision()`) | provisionar, provisionamento |
| runtime (`EngineRuntime`) | runtime (o runtime) |
| client (opened by the `launch` fixture) | cliente |
| standalone (`launch`, an `@e2e-dev/core` program) | avulso |
| uncaught error | erro não capturado |
| touchscreen (`web({ touchscreen: true })`) | tela sensível ao toque |
| density-independent pixels (dp) | pixels independentes de densidade (dp) |
| logical unit (of the viewport) | unidade lógica |
| coast (content moving on after a swipe) | seguir por inércia, rolagem por inércia |
| session daemon (`e2e session`) | daemon de sessão |
| `appIdentity` (target key; engine method) | a `appIdentity` do alvo (feminino); o método `appIdentity` da engine |
| served app (a `server()` service) | app servido |
| fresh input (a `unique()` param) | valor de entrada novo (`entrada` alone is a cache entry) |
| replay check (saved with an `agent.act` recording) | verificação de replay |
| assertion check (saved for `agent.assert`) | verificação de asserção |
| numeric slot (in a replay check's `pattern`) | marcador numérico |
| hand-edited (a recording) | editado à mão |
| standalone build (of a browser) | build avulso |
