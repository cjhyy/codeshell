# Author a native CodeShell plugin

Run `code-shell plugin init my-plugin` to create an empty project with a session-start hook. The directory name becomes the plugin name. Start it with a lowercase letter and use up to 32 lowercase letters, digits or hyphens.

A schema version 2 manifest at `.codeshell-plugin/plugin.json` names the entry, the plugin API version, and its contributions. Register those contributions with `ctx` during setup. A tool named `uptime` in `work-clock` appears to the model as `plugin__work-clock__uptime`.

## Try the examples

The coding package ships two working examples under `dist/plugin-authoring/examples`. The [publish-policy entry](examples/publish-policy/entry.ts) asks the user to review a publication. The [work-clock entry](examples/work-clock/entry.ts) exposes a tool and releases its background state when its generation stops. Both use `definePlugin`. The package build bundles the SDK into each JavaScript entry so the installed snapshot can run it.

Run these commands from the packaged `dist/plugin-authoring` directory.

```sh
code-shell plugin validate examples/work-clock
code-shell plugin test-hook examples/publish-policy examples/publish-policy/event.json
```

The second command returns an `ask` decision. To replay another recorded event, supply its original `name`, `isSubAgent` flag and `data` object. Optional session and working-directory fields are passed through to the handler.

Validation and hook replay execute local plugin code in a child process with a temporary data directory. They use the same source projection, declaration checks and hook timeout as the host. They leave the installed plugin registry untouched.

## Preview a change

Run `code-shell plugin dev examples/work-clock`. The foreground host installs and approves the selected directory in a temporary profile. It prints plugin logs and a local debugger URL. Attach a Node debugger to that URL. Saving a change validates the plugin, reinstalls it and refreshes the running generation. A failed validation leaves the previous generation available. Ctrl+C stops the effects and closes the preview.

To use a finished plugin in your normal workbench, install its directory and review the requested contributions in Extensions.

For your own TypeScript project, bundle `@cjhyy/code-shell-core/plugin` into the JavaScript named in `main`. For example, run `bun build entry.ts --target=node --outfile plugin.mjs` from a development workspace with the SDK installed, then put the bundled entry and manifest in the directory you validate.
