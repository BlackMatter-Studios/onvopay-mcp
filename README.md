# onvopay-mcp

Unofficial [MCP](https://modelcontextprotocol.io) server (stdio) for the REST API of
[ONVO / OnvoPay](https://onvopay.com). It lets an AI agent read your payments, customers,
subscriptions and catalog, and search [ONVO's documentation](https://docs.onvopay.com).

This project is maintained by BlackMatter Studios. It is **not** made or endorsed by ONVO.

## Install

Requires Node 20 or newer.

```sh
git clone https://github.com/BlackMatter-Studios/onvopay-mcp.git
cd onvopay-mcp && npm install
```

Store your secret key outside any client config, readable only by you:

```sh
mkdir -p ~/.config/onvopay-mcp && umask 077
printf 'ONVO secret key: '; read -r -s k; echo
printf 'ONVO_SECRET_KEY=%s\n' "$k" > ~/.config/onvopay-mcp/credentials; unset k
```

Then register the server, for example with Claude Code:

```sh
claude mcp add -s user onvopay -- node /path/to/onvopay-mcp/server.mjs
```

Start with a **test** key. `onvo_status` shows which mode is active.

## Tools

| Tool | What it does |
| --- | --- |
| `onvo_status` | Key mode (live or test) and which writes are enabled |
| `onvo_list`, `onvo_get` | Read any resource |
| `onvo_payment_intent_report` | One payment with its customer, fees and warnings |
| `onvo_list_endpoints`, `onvo_endpoint_schema` | Browse the API contract |
| `onvo_docs_search`, `onvo_docs_page` | Read the official docs |
| `onvo_write` | Allowlisted writes, off by default |

## Writes

Nothing is written unless you opt in through the server's `env`:

| Variable | Allows |
| --- | --- |
| `ONVO_MCP_ALLOW_PRICE_WRITES=1` | Only `POST /v1/prices` |
| `ONVO_MCP_ALLOW_WRITES=1` | Prices, customers, payment intents (create, cancel, capture), refunds, and cancelling subscriptions with a test key |

Creating a price, capturing, refunding and cancelling a subscription also require
`confirm: true` in the call. Confirming a payment and deleting objects are not available.

## Other settings

| Variable | Purpose |
| --- | --- |
| `ONVO_SECRET_KEY` | Overrides the credentials file |
| `ONVO_CREDENTIALS_FILE` | Another credentials file, for a second account |
| `ONVO_MCP_USER_URL_TEMPLATE` | Link payments to your own tooling, e.g. `https://app.example/users/{id}` |

## Development

`npm test`. Refresh the endpoint index with `npm run gen:endpoints`.

## License

Apache-2.0
