# Use a model on your own graphics card

A model served on one of your computers can be picked on the phone like any
other, on every linked computer. It runs in phren agent (`npm install -g @phren/agent`
on each computer that should start chats with it).

For OpenCode, see [Qwen4 settings, tool calls and cache measurements](local-models.md).

## 1. Start the server

Any server with OpenAI's `/v1/models` and `/v1/chat/completions` works:
`llama-server`, Ollama, LM Studio or vLLM. With `llama-server`:

```bash
llama-server -m ~/models/sample.gguf --host 192.168.1.9 --port 8080 -c 65536 -np 1
```

- `--host` is this computer's address on your private network (home network or
  VPN). Never use a public address, and do not forward the port.
- Tool calls need the chat template engine. It is on by default; an older version
  needs `--jinja`, and without it the agent can talk but not work.
- `-c` is how much the model holds, shared by the `-np` slots. An agent needs
  at least 32,768. phren reads the size from the server and shortens a long chat
  before it is full.
- `--api-key-file FILE` asks every computer for a key (optional).

Ollama and LM Studio do not report the size over this interface; phren then
assumes 32,768, so start them with at least that.

## 2. Tell phren the address, once

```bash
phren model-server set http://192.168.1.9:8080 --computer desk
```

The address is kept in your private store, beside the list of your computers,
and reaches the others with the next sync. A public address is refused, also
when a name leads to one.

If the server wants a key, set it on each computer that uses it. It stays there
and is never synced:

```bash
phren model-server key < key.txt
```

`phren model-server` shows the address and the models, `phren model-server off`
removes the setting.

## 3. Pick it on the phone

Start a new phren agent chat and choose the model; it is listed with the
computer it runs on. While the server is off, its last models stay listed as
unavailable, and starting one says so instead of opening a chat that fails.

| Message | What to do |
|---|---|
| The model server on … does not answer | Start it, and check that this computer reaches the address |
| The model server wants a key | `phren model-server key` on the computer that starts the chat |
| … is not loaded on … now | The server runs another model; choose that one |
