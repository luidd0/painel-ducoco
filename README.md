# Painel Ducoco: GitHub + Firebase

```
Rock-at (API) ──> GitHub (tarefa a cada 15 min) ──> Firestore ──> Painel no Firebase Hosting (com login)
```

- **GitHub**: guarda o código, roda a sincronização com a Rock-at e publica o painel.
- **Firebase**: hospeda (Hosting), faz o login (Auth) e guarda os dados (Firestore). Tudo no plano gratuito (Spark), sem cartão.
- O Supabase sai: as tabelas `leituras` e `promotor_contato` passam para o Firestore.

## Agenda da sincronização (horário de Brasília)
- Seg a sex: 07:00 às 16:00, a cada 15 min (37 execuções/dia)
- Sáb: 07:00 às 11:00, a cada 15 min (17 execuções)
- Cerca de 880 execuções/mês. O GitHub pode atrasar alguns minutos em horário de pico.

## Franquia da Rock-at (ponto crítico)
5 mil requests/mês **por contexto**, divididas entre todos os tokens da organização
(Ducoco, Compartilhado, Compactor). Sem saldo, o excedente é **recusado**.

| Contexto | Frequência | Teto de segurança/mês |
|---|---|---|
| Visitas | a cada 15 min | 3.000 |
| Formulários | 1x por hora | 600 |
| Pesquisas | 1x por hora | 600 |
| Roteiros | 1x por dia (07h) | 100 |
| Fotos | 1x por dia (07h) | 300 |

O consumo é contado em `controle/consumo_AAAA-MM` no Firestore. Ao bater o teto, o contexto para e o painel mantém o último dado.

## Configuração (uma vez)
1. **Firebase**: criar o projeto, ativar Hosting, Firestore e Authentication (e-mail/senha). Criar o seu usuário.
2. **Conta de serviço**: no Firebase, gerar a chave JSON da conta de serviço.
3. **GitHub**: repositório público só com código (sem dados). Dados ficam no Firestore, que exige login.
4. Em *Settings > Secrets and variables > Actions*, os segredos:
   - `FIREBASE_SERVICE_ACCOUNT`: o JSON da conta de serviço
   - `ROCKAT_TOKEN`: o token `rkat_...` da Ducoco (colar só aqui, nunca no código ou no chat)
   - `DB_HOST`, `DB_NAME`, `DB_USER` e `DB_PASSWORD`: endereço, banco, usuário e senha da view (nada disso fica no código)
5. Projeto Firebase: `painel-ducoco` (Firestore em São Paulo, regras já publicadas).

## Publicação com aprovação
- Alteração em pull request: gera um **link de prévia**, que expira em 7 dias.
- Merge na `main`: publica no endereço oficial.

## Pendências
- [ ] Caminhos dos endpoints da Rock-at e formato de paginação (em `sync/rockat.mjs`, campos `caminho`)
- [x] Painel sem dados no HTML: tudo vem do Firestore depois do login (lista de acesso na coleção `acesso`)
- Nomes de promotores e lojas (`mapas.json`) ficam em `config/mapas` no Firestore, nunca no repositório
