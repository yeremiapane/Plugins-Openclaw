# API Versioning

List your public interfaces (REST, protocol, CLI, configuration files) and the version of each.

| Interface | Version | Guarantee |
|---|---|---|
| {{API}} | v1 | no breaking change within one MAJOR |

Considered **breaking**: removing/renaming a field, endpoint, flag, or environment variable; changing the meaning of a value;
rejecting input that was previously accepted (except documented security tightening).
Considered **safe**: adding an optional field/endpoint/flag.
