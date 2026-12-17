# Run a Scape with a different provider

A Space takes a package, an expected manifest digest, an entry name and optional signal values. The local provider works in the current process. The worker provider runs each job in a new Node worker. The worker has a ten-second time limit and the file permissions of the caller. Neither provider runs screen programs.

Run these commands from the repository root. Replace `DIGEST` with the `sha256:…` value from the [selected package](viewer.md). Use an entry that holds a number, `picture`, or a scene.

```sh
node apps/player/tools/space.ts local night.scape DIGEST picture
node apps/player/tools/space.ts worker night.scape DIGEST picture
```

Each result includes the manifest digest and language. A number job returns a value. A picture job returns the digest of the shader source. The same shader can produce different pixels on different graphics cards.

The player can also switch from a live editor to a memory session. A snapshot carries the active scene, palette and transition separately from the saved entries. A host that disconnects must supply local media URLs or open a portable package. A snapshot alone contains media addresses.
