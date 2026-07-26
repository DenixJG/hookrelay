# 5. SSRF defence, and the window most implementations leave open

## Context

The destination URL is chosen by a third party. That makes every delivery an outbound request
to an address someone else controls, which is the classic server side request forgery setup:
point the URL at `169.254.169.254` and the service fetches cloud credentials on your behalf.

Validating the URL and then handing it to an HTTP client is the obvious approach and it does
not work.

## Decision

Own the connect step. Resolve the hostname, check every address the name answers with, and
hand the connector an address rather than a name, keeping `servername` on the original
hostname so SNI and certificate validation still work.

An allow list of routable public unicast, not a block list of known bad ranges. Loose IPv4
notations are refused outright. Redirects are never followed. Response bodies are read with
a bound.

## Consequences

The reason the connect step has to be owned is specific to undici, and it is not obvious.
undici ignores Node's `http.Agent` and resolves the hostname again when it opens the socket,
so the usual resolve once and pin the address defence is silently defeated: the validated
address is never the one connected to. There is an open issue about it in the Node
repository. The test that proves the pinning works connects to a hostname under `.invalid`,
which no resolver will ever answer, so the request can only succeed if the address was
pinned.

The allow list costs nothing because `ipaddr.js` already classifies every address into a
named range, and it fails closed: a range assigned to the internet in future is refused
until somebody deliberately allows it.

Loose IPv4 notations are refused not because the parse is wrong but because our checker and
whatever finally opens the socket could disagree about what `0177.0.0.1` means, and that
disagreement is the bypass. `::ffff:127.0.0.1` is unwrapped before judging, or the loopback
interface is reachable through a string that reads as public IPv6.

There is one escape hatch, `UNSAFE_ALLOW_LOCAL_TARGETS`, which opens plain http and private
addresses together and only answers to the literal string `true`. It prints a warning at
start up. One switch rather than two, because two invite turning on one and believing the
other still protects something. The end to end tests do not use it: they inject a permissive
check instead, so no environment variable exists that can open this in production.
