# Repository guidelines

- Write JavaScript-family source in TypeScript. Keep generated JavaScript in ignored build directories and do not commit `.js`, `.jsx`, `.mjs`, or `.cjs` files.
- Declare only methods in public SDK interfaces. Keep backing state private and expose values through methods such as `getUrl()` and `getCode()`.
- Define configuration, request, and response data as type aliases.
