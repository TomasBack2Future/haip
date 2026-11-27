# HAIP hotel voice profile

This Interceptor Standard profile has a [main prompt](main-prompt.md),
[extraction fields](extraction-fields.json), and a
[DSH expert skill](skills/haip-hotel-front-desk/SKILL.md).

Apply the four extraction definitions as the incremental extraction agent's
`output_definition`. The expert maps check-in, check-out, adults, and children
to the current availability request. The active property comes from the
Connect key. FAQ queries come directly from the current caller question and
read the latest published answer.

Both [read tool bindings](skills/haip-hotel-front-desk/build.json) use the same
`haip-hotel-connect` credential scoped to
`https://rong.agoralab.co/hotel`. Save the credential through the DSH runtime's
tool-credential API. The runtime skill can be assembled from its two source files.

```sh
python3 -c 'import json,pathlib; p=pathlib.Path("voice/haip-hotel/skills/haip-hotel-front-desk"); d=json.loads((p/"build.json").read_text()); d["content"]=(p/"SKILL.md").read_text(); print(json.dumps(d,ensure_ascii=False))'
```

The target environment attaches the resulting skill alongside its existing
Interceptor Harness protocol. The available voice tools are FAQ retrieval and
room availability. Staff carry out bookings, report repairs, and manage FAQ
entries from the HAIP dashboard. [Deployed API contract](../../docs/hotel-faq.md)
