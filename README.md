# t3-frontend

My custom frontend for [T3 Code](https://github.com/pingdotgg/t3code), an app for working with coding agents like Claude Code and Codex. This unofficial fork changes the web and desktop UI and works with your existing T3 Code server.

![The Sunset theme with a cloud background, 2 threads in the Working section, and the thread details panel open](./docs/images/sunset.png)

<details>
<summary>See the composer glow while a thread is working</summary>

![The coral glow around the stop button brightens and fades as the golden hour thread runs tests. The gallery thread is waiting.](./docs/images/sunset.gif)

</details>

The **Sunset** theme pairs neutral grays with coral accents. You can pick separate photos for light and dark mode, dim the background, or blur just the area behind messages.

Each thread shows its project and agent below the title. The composer fits on one row, with the model picker underneath. Pull requests that need your review appear first.

## Try it in T3 Code

With [Vite+ installed](./docs/operations/00_development.md#first-checkout), run these commands in the repo root.

```sh
vp i
vp run dev:web
```

In the desktop app, choose **View → Use Custom Frontend** and paste the local URL Vite prints. The [custom frontend guide](./docs/user/custom-frontends.md) covers using a built folder and switching back.

Screenshot background by [Patrick Hodskins on Unsplash](https://unsplash.com/photos/cloud-formation-Qha_QHdASVo).

This fork is independent of T3 Tools, Inc. The [MIT license](./LICENSE) covers the source code. [Trademarks and branding](./TRADEMARK.md) belong to T3 Tools, Inc.
