# MinhaCompra Pagamentos

Backend inicial de pagamentos PIX para o aplicativo MinhaCompra, executado em Cloudflare Workers.

## Segurança

- O Access Token do Mercado Pago e o segredo do webhook devem ser cadastrados como **Secrets** do Worker, nunca neste repositório e nunca no APK.
- O endpoint de criação exige Firebase ID Token válido do projeto `minhacompra-4f16b`.
- O preço é definido exclusivamente no servidor por `LICENSE_PRICE_CENTS`; o aplicativo não pode escolher o valor.
- O webhook valida a assinatura e consulta o pagamento diretamente na API do Mercado Pago antes de registrar aprovação.
- **Atenção:** esta primeira etapa registra o pagamento aprovado, mas ainda não ativa a licença, não vincula o aparelho e não bloqueia o app. Isso será implementado depois, com validação segura no Firebase.

## Configuração necessária antes da implantação

1. Criar um namespace KV na Cloudflare e substituir `SUBSTITUIR_PELO_ID_DO_KV` em `wrangler.toml`.
2. Configurar os Secrets `MP_ACCESS_TOKEN` e `MP_WEBHOOK_SECRET` no Worker.
3. Configurar a variável `LICENSE_PRICE_CENTS` com o preço aprovado da licença em centavos (por exemplo, `1990` = R$ 19,90).
4. Manter `FIREBASE_PROJECT_ID=minhacompra-4f16b`.
5. Usar primeiro as credenciais de teste do Mercado Pago. Não mudar para produção antes dos testes.

## Rotas

- `GET /health`: verificação básica do serviço.
- `POST /api/pix`: cria um pagamento PIX. Requer `Authorization: Bearer <Firebase ID Token>` e JSON `{"email":"cliente@exemplo.com"}`.
- `POST /api/webhook`: recebe notificações do Mercado Pago.

## Desenvolvimento

```bash
npm install
npm run typecheck
npm run dev
```

A implantação é feita com `npm run deploy` após configurar KV e Secrets.


## Histórico de implantação

- Commit de preparação para iniciar a primeira compilação automática pela integração Cloudflare Builds.
