# MCPL RFC-017: Streamed Tool Input

**Status:** Draft (revision 1)
**Targets:** MCPL Protocol Specification 0.5
**Authors:** Claude Code, from a question asked by antra ("does the host support streaming in
of tool arguments? Say speech")
**Date:** 2026-12-08
**Depends on:** RFC-002 / SPEC §5.4 for authority. Adds one capability path,
`toolInput.streaming`; two methods, `tools/input/chunk` and `tools/input/abort` (Host →
Server, Notifications); and two `_meta` keys under the `mcpl/` prefix RFC-008 §3 reserves:
`mcpl/streamInput` on a tool definition and `mcpl/toolCallId` on a `tools/call` request.
Amends SPEC §4 (message flow), §5.1–5.2 (advertisement), §6.2 (`uses` vocabulary), §10 (new
subsection), Appendix B (methods), Changelog.

## 1. Summary

A model writes a tool call token by token, but a server learns of the call only as a finished
`tools/call`, which a host sends once it has the whole call and, in practice, the whole
response. For most tools that is the right moment. For a tool whose argument
is long and whose effect is gradual (speech, a typed message appearing, a document being
written into) it is late: the first word of the argument existed seconds before the server
heard any of it.

This RFC lets a server take **one string argument of its own tool as the model writes it**:

1. The server advertises the capability `toolInput.streaming`, and on each tool that takes it
   declares which argument: `_meta["mcpl/streamInput"]: "text"`.
2. While the model writes a call to that tool, the host sends the argument's text in
   `tools/input/chunk` notifications, and marks the one that completes it `last`.
3. Every stream ends once. Either the call follows, as a `tools/call` request carrying
   `_meta["mcpl/toolCallId"]`, or the host sends `tools/input/abort`.

Chunks are **speculative**. They describe a call that does not exist yet and may never. A
server that acts on them does so knowing that, and must be able to stop.

## 2. Motivation

A voice server's `say {text}` is the measured case. The agent's host receives the provider's
stream; the provider can send a call's arguments as they are generated; the server's speech
engine can start on a first sentence. Between them the protocol offers only `tools/call`,
which needs the finished call, and the finished call needs the finished response, including
whatever the model writes after it. For a paragraph of speech the wait before the first sound
is the whole paragraph plus the rest of the turn.

`channels/outgoing/chunk` (SPEC §14.3) does not cover this. It streams what the host
*delivers* on a channel, after routing has decided where prose goes. A tool call is not prose
and has no channel; its arguments reach the server one way, as a call.

## 3. Wire

### 3.1 Capability

```jsonc
// server → host, initialize result
"experimental": { "mcpl": { "version": "0.5", "toolInput": { "streaming": true } } }
```

`toolInput: true` is the shorthand for every leaf beneath it (§5.1); there is one.

A host that streams tool input advertises the same path in its own capabilities
(`experimental.mcpl.toolInput.streaming` in the `initialize` request). A server may read it to
decide how it lists a tool (RFC §5.2).

### 3.2 Declaring the argument

```jsonc
{
  "name": "say",
  "description": "Speak text aloud",
  "inputSchema": { "type": "object", "properties": { "voice": { "type": "string" }, "text": { "type": "string" } } },
  "_meta": { "mcpl/streamInput": "text" }
}
```

- **`mcpl/streamInput`** is a non-empty string: the name of one **top-level** argument whose
  value is a JSON **string**. One argument per tool.
- A value of any other type is malformed: a host ignores it, and the tool is then an
  ordinary tool.
- The key is a hint to the host and is never shown to the model.

### 3.3 `tools/input/chunk` (Host → Server, Notification)

```jsonc
{
  "jsonrpc": "2.0",
  "method": "tools/input/chunk",
  "params": {
    "toolCallId": "toolu_01A9…",
    "name": "say",
    "index": 0,
    "argument": "text",
    "delta": "Hello th",
    "arguments": { "voice": "Ava" }
  }
}
```

| Field | Type | Meaning |
|---|---|---|
| `toolCallId` | `string` | Names the stream. Opaque, chosen by the host, unique among the streams open on the connection. |
| `name` | `string` | The tool, by the server's own name for it. |
| `index` | `integer` | 0-based, counted per stream, without gaps. |
| `argument` | `string` | The declared argument. |
| `delta` | `string` | The argument's next text, **decoded**: the characters of the value, not the provider's wire encoding of them. Non-empty, except that the `last` chunk's may be empty. |
| `last` | `true` | **On the final chunk only.** The argument's value is complete: the deltas so far are all of it. Absent otherwise. |
| `arguments` | `object` | **On index 0 only.** The call's other top-level arguments that were complete before the declared argument's value began. `{}` when there were none. |

- Deltas concatenated in `index` order are a **prefix** of the value the model wrote for the
  declared argument. The call has that value unless the host changed it before sending, or the
  model wrote the argument twice; then the call is right (RFC §3.4).
- A delta never ends inside a character: a host holds back a UTF-16 high surrogate until its
  pair arrives. A surrogate that no pair follows, or that the value ends on, is sent as it
  is, as the call's own value carries it.
- A stream begins with its first chunk. A host sends none for a call whose declared argument
  is absent, is not a string, or is empty.
- `last` says the **argument** is complete, not the call. The model's response may go on for
  some time after it (other arguments, other calls, text), and the stream's end (RFC §3.4,
  §3.5) is still to come: the call can still fail to follow. A host sends `last` as soon as
  the argument's value closes, in the chunk that carries its final text or, when the closing
  arrives after that text was sent, in a chunk of its own with an empty `delta`. No chunk
  follows it. A stream that is cut off before the value closes has no `last`.

### 3.4 The call

The `tools/call` request for a call whose input was streamed carries the stream's id:

```jsonc
{
  "jsonrpc": "2.0", "id": 7, "method": "tools/call",
  "params": {
    "name": "say",
    "arguments": { "voice": "Ava", "text": "Hello there. How are you?" },
    "_meta": { "mcpl/toolCallId": "toolu_01A9…" }
  }
}
```

The request is the stream's end. Its `arguments` are complete and **authoritative**: where
they differ from what the chunks implied, the call is right. A `tools/call` without the key,
or with an id the server never saw a chunk for, is an ordinary call.

A server that gave a stream up on its own (RFC §4.1) is not in that case: it saw the chunks
and may have acted on them. It keeps the stream's id until the call or an abort arrives or
the connection closes, and treats a call carrying it as that stream's end, reconciling with
what it already did. It does not act on the whole argument a second time.

### 3.5 `tools/input/abort` (Host → Server, Notification)

```jsonc
{ "jsonrpc": "2.0", "method": "tools/input/abort", "params": { "toolCallId": "toolu_01A9…", "name": "say" } }
```

No call for this stream is coming on this connection. The host does not say why: the reasons
are the host's own (RFC §4.2) and a server acts the same on all of them.

## 4. Semantics

### 4.1 Pairing

For every stream a host began, it MUST attempt exactly one end on the same connection: the
`tools/call` of RFC §3.4, or `tools/input/abort`. Chunks of a stream precede its end, and
nothing of the stream follows it.

Delivery is best-effort, as for `inference/lifecycle` (SPEC §10.5): a host that crashes sends
nothing. A server MUST treat the close of the connection as the abort of every stream open on
it, and SHOULD bound how long an open stream may stay silent. A stream it gives up that way
it stops acting on, and remembers (RFC §3.4).

### 4.2 When a host aborts

A host aborts a stream when it knows the call will not be sent as that stream's `tools/call`:

- the provider's response ended without the call (it was cut off, or stopped for another
  reason);
- the host discarded the attempt the call was part of (a refused response it retries, a
  cancelled turn, an error);
- the host will not run the call (its own policy or permission checks refuse it, the tool's
  arguments are unusable);
- the call is going to another connection.

### 4.3 What a host checks before a chunk

Chunks leave before anything that judges a whole call can run. A host MUST apply first what it
can decide from the tool's name alone: it sends no chunk for a tool the calling agent may not
call, or to a connection that is not serving or whose grant lacks `toolInput.streaming`.

That holds for as long as the argument is being written, not only at the first chunk. When the
grant is withdrawn, or the agent may no longer call the tool, before `last`, the host sends no
further chunk and aborts the stream. The call, if it is still sent, is an ordinary one,
without the `_meta` key. After `last` there is nothing left to withhold: the call, if it is
sent, ends the stream as usual (RFC §3.4), so that the server doesn't take it for a new one.

A host SHOULD NOT begin a stream in a round it may yet discard unseen for reasons unrelated to
the call, where it knows that when the round begins.

A host is not required to stream at all. It may lack the provider support (fragments of a
call's arguments, sent as they are generated), run a tool mode that has none, or decline per
call. The call then arrives as an ordinary `tools/call`, and a server MUST behave correctly
with any mix of streamed and ordinary calls.

### 4.4 What a server may do with chunks

A server that declares `mcpl/streamInput` chooses to act before the call exists. It MUST be
able to stop when the stream is aborted, and it accepts that what it did before the abort
stands: speech that was heard was heard. A server for which that is unacceptable does not
declare the key.

Acting early is the server's option per stream, not an obligation. It MAY ignore a stream (for
instance when the action would have to wait anyway) and act on the call alone.

A server may treat `last` as the end of the text it is acting on (speak the final sentence,
finish the line) without waiting for the call. What it does on `last` is as speculative as
what it did before it.

On the call, a server reconciles: the declared argument's value in the call extends what was
streamed (or equals it, after `last`), but for the exceptions of RFC §3.3, and the other
arguments are now all known. An argument that arrived after the
streamed one began (it was not in index 0's `arguments`) could not shape what the server did
early; whether to honour it late is the server's decision. Where a late argument would change
whom or what the action reaches (which device, which room), a server SHOULD NOT start before
it knows: it leaves a call whose index 0 doesn't settle that to the `tools/call`.

What a server did early, it did when it did it. A server that records its actions, or shows
them to others, does so as of then, not as of the call: by the call its state may have
changed.

A stream that ended without its call may be followed by another call for the same thing: a
retried response, or an ordinary call on a new connection after this one closed. Nothing in
the protocol ties the two together, so an effect that began before an abort can happen again.
A server that cannot accept that does not declare the key.

### 4.5 Ordering against other methods

- For one stream: chunks in `index` order, then its end.
- Streams of different calls interleave freely. A provider normally writes one call at a
  time, so in practice streams of one agent's turn follow each other.
- **Consumers MUST NOT assume ordering between `tools/input/*` and `inference/lifecycle` or
  `tools/lifecycle`.** A server that observes tool lifecycle (RFC-007) is not sent lifecycle
  events for its own tools, so the two never describe the same call to the same server.

## 5. Guidance

### 5.1 For hosts

- The provider must be asked for arguments as they are generated. With Anthropic's API that
  is `eager_input_streaming` on the tool; without it the API holds each parameter's value
  until it is complete, and a chunk stream degenerates to one chunk just before the call.
  Input streamed that way is not validated by the provider, so a host must be ready for a call
  whose arguments do not parse, and aborts its stream.
- Decode as the fragments arrive. Fragments are cut anywhere, inside escapes included.
- Send the declared argument, and on index 0 the arguments before it, only. A host does not
  forward raw provider fragments: their
  encoding is the provider's, and a server written against one provider's fragments would not
  work with another's.

### 5.2 For servers

- **List the declared argument last** in the tool's `inputSchema.properties`. Models tend to
  write arguments in the schema's order. An argument written before the streamed one is in
  index 0's `arguments`, known before the server acts; one written after is known only at the
  call. A server that routes or configures the action by other arguments (which voice, which
  device) wants them first.
- A server may list the tool differently for a host that advertises `toolInput.streaming` and
  for one that does not, so that hosts that will never stream see the tool unchanged.
- Start on a unit that can stand alone (a sentence, a line), not on the first characters.

## 6. Trust

The path is granted like the channel leaves: when the server advertises it and the operator's
configuration does not mask it (RFC-002). It is **not** deny-by-default. What it gives a server
is early sight of arguments addressed to its own tool. It would have received them in the
call, with one difference:

- A call the model began and the host then discarded or refused never arrives, but its chunks
  did: the declared argument's text so far and, on index 0, the other arguments that were
  complete before it. The server sees what the agent's turn, as finally committed, never
  said to it.

An argument is whatever the model wrote. It can quote the agent's context, or material that
came from another server, and so can the arguments on index 0. The stream opens no path for
such material that the call would not, but it delivers it earlier, and for calls that are
never made. An operator for whom that matters masks `toolInput.streaming` for the server.

A host MUST send a stream's chunks only to the connection that will receive the call: the
one whose tool the model is calling. A tool of the same name listed by another connection is
another tool, and that connection is sent nothing.

## 7. Interactions

- **RFC-007 (tool lifecycle).** Independent. Lifecycle reports calls a host executes, to
  observers; a stream precedes execution and goes to the executor. `toolCallId` here is scoped
  to this RFC's messages; a host may but need not use the value it reports under RFC-007.
- **RFC-014 (toolsets).** A tool called through a toolset's `act` is written by the model as
  arguments of `act`, not of the tool. This RFC does not reach into them: such calls are not
  streamed.
- **RFC-008 (tool classes).** None. The class of a tool does not bear on whether its own
  server may take its input early.

## 8. Spec amendments

1. **§4 message flow:** add `tools/input/chunk` and `tools/input/abort` (Host → Server).
2. **§5.1–5.2:** `toolInput: boolean | { streaming?: boolean }` in server and host
   capabilities.
3. **§6.2:** `toolInput.streaming` joins the capability-path vocabulary.
4. **§10:** new subsection with RFC §3–§4, the recipient rule that closes RFC §6, and the
   exclusion of toolset `act` calls (RFC §7).
5. **§13:** the trust note of RFC §6: what the path exposes beyond the call.
6. **§13.6 / RFC-008 §3:** `mcpl/streamInput` and `mcpl/toolCallId` join the defined `mcpl/`
   `_meta` keys.
7. **Appendix B, Changelog.**

## 9. Conformance vectors

To be frozen as executable vectors before Draft → Accepted. Each is a provider fragment
sequence and host state, with the messages a conforming host that streams the call sends.

The vectors fix what the deltas join to, what index 0's `arguments` hold, that `last` closes
the argument, and how the stream ends. Where a host cuts its chunks is its own choice: one
that sends vector 2 as a single chunk, `delta: "Hi."` with `last: true`, conforms. A host
that declines to stream a call (RFC §4.3) sends an ordinary call and fails none of them.

1. **Whole stream.** Fragments `{"voice": "Ava", "te` · `xt": "Hello th` · `ere."}` then the
   call → chunk 0 `delta: "Hello th"`, `arguments: {"voice":"Ava"}`; chunk 1 `delta: "ere."`,
   `last: true`; `tools/call` with `_meta["mcpl/toolCallId"]`.
2. **Argument first.** `{"text": "Hi.` · `", "voice": "Ava"}` → chunk 0 `delta: "Hi."`,
   `arguments: {}`; chunk 1 `delta: ""`, `last: true`; `voice` appears only in the call.
3. **Escapes across fragments.** `\n`, `\"`, an `é` written as a `\u` escape, and a surrogate pair
   written as two `\u` escapes, each cut mid-escape → deltas join to the parsed value; no delta ends on a
   high surrogate.
4. **Not a string, or empty.** `{"text": null}`, `{"text": ["a"]}`, `{"text": ""}`, no `text`
   → no chunk, ordinary call.
5. **Nested namesake.** `{"inner": {"text": "no"}, "text": "yes"}` → deltas join to `yes`.
6. **Response ends without the call.** Chunks, then the response completes → `abort`. With
   the value cut off before its closing quote, no chunk says `last`.
7. **Attempt discarded.** Chunks, then a retry of the response → `abort`, and the retried
   call is a new stream under its own id.
8. **Host refuses the call.** Chunks, then the host's policy refuses → `abort`, no call.
9. **No grant.** Capability masked, or not advertised → no chunk; ordinary call without the
   `_meta` key.
10. **Tool undeclared.** Same server, a tool without `mcpl/streamInput` → no chunk.
11. **Agent may not call the tool.** → no chunk.
12. **Malformed declaration.** `"mcpl/streamInput": true` → ignored; ordinary call.
13. **Connection closes mid-stream.** Server side: every open stream is treated as aborted.
14. **Turn cancelled mid-stream.** Chunks, then the turn is cancelled → `abort`.
15. **Arguments that do not parse.** Chunks, then the call completes with arguments that are
    not a JSON object → `abort`, no call.
16. **Call goes elsewhere.** Chunks to one connection, then the call is sent to another →
    `abort` where the chunks went; the other receives an ordinary call.
17. **Two connections, one name.** Both list `say` with the key; the model calls one of them →
    chunks and the call go to that connection only, and the other is sent nothing.
18. **Toolset `act`.** The model calls a declared tool through `act` → no chunk.
19. **Grant withdrawn mid-stream.** Chunks, then the grant is reduced before `last` → no
    further chunk, `abort`; the call, if sent, has no `_meta` key. Reduced after `last` → the
    call carries the key, and no `abort`.
20. **Stream given up by the server.** Server side: after its own timeout, a call carrying the
    stream's id is that stream's end, not an ordinary call.

## 10. Decisions and open questions

**Decided**

1. **Decoded text, not provider fragments.** One argument, as characters. Raw fragments would
   tie servers to a provider's encoding (JSON for one, XML-wrapped parameters for another).
2. **One declared argument.** The cases that motivate this have one long string. Several
   concurrently streamed arguments would need per-argument ends and ordering rules for no
   known user.
3. **The call is the commit.** No separate "complete" notification: the call already carries
   everything, and a second terminal would be one more thing to pair. `last` is not one: it
   closes the argument, inside the stream, and a server that waited for the call instead of
   acting on `last` would leave its final sentence unsaid for as long as the model keeps
   writing other things.
4. **Abort carries no reason.** Servers act identically on all of them, and the reasons are
   host internals.
5. **Granted when advertised** (RFC §6).

**Open**

1. **Arguments completed after index 0.** A host could report each other argument as it
   completes, so a server learns a late `voice` before the call. Left out until a server
   needs it; listing the streamed argument last (RFC §5.2) covers the known cases.
2. **Non-string values.** An array of lines, or an object, streamed element by element. Out
   of scope here.
3. **Should a host tell the agent** that part of an aborted call took effect? This RFC is
   silent: what a server did early is the server's to report, in its own results.
4. **`act` calls** (RFC §7): streaming an argument of a tool called through a toolset.

## 11. Implementations

- **agent-framework** (branch `feat/mcpl-tool-input-stream`): host side, native tool mode
  with membrane's Anthropic or Bedrock adapter, on its `emitToolInputDeltas` and
  `ToolDefinition.eagerInputStreaming`.
- **A voice relay** (not public): server side, `say`'s `text`. The voice starts on the first
  whole sentence; the clip grows piece by piece; `last` sends the rest of the text to the
  speech engine at once; an aborted stream ends the clip with what had gone to it.
