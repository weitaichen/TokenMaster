# Character sprites

## Provenance and licence

The eight bundled packs are frames from **Ninja Adventure Asset Pack** by
**pixel-boy**.

- Licence statement: <https://pixel-boy.itch.io/ninja-adventure-asset-pack> —
  "Creative Commons Zero (CC0) license … you can use them in your own games,
  even commercial ones. Attribution is not required but appreciated."
- Files taken from the author's own repository:
  <https://github.com/pixel-boy/NinjaAdventure> (`content/character/…`)

**One caveat worth knowing:** the GitHub repository itself carries no `LICENSE`
file and no README. The CC0 grant above comes from the author's itch.io page for
this same pack, not from the git repository. Same author, same artwork, but if
you need a licence statement inside the source tree for compliance purposes,
that is where it stands today.

Attribution is not required, but the app credits pixel-boy in the About panel
anyway.

**No 仙劍奇俠傳 (Chinese Paladin) artwork is used anywhere in this project.**
Those sprites belong to Softstar. "李逍遙" is only the display name of the
default character and can be changed in `character.json` or the settings.

Each pack repeats its own provenance in a `credit` block inside its
`character.json`, so a folder copied out of this tree still carries its licence
with it.

| Folder | Display name | Gender |
| --- | --- | --- |
| `lixiaoyao/` | 李逍遙 | male |
| `qingshan/` | 青衫少年 | male |
| `ranxu/` | 髯鬚劍客 | male |
| `baifa-elder/` | 白髮老者 | male |
| `douli-nvxia/` | 斗笠女俠 | female |
| `jinchai/` | 金釵劍女 | female |
| `xueyi/` | 雪衣仙子 | female |
| `zixuan/` | 紫萱 | female |

## The tamagotchi is not from here

`電子雞` mode does not use these packs at all. Its six forms — egg, then one per
cultivation realm — are drawn in `src/renderer/tamagotchi.ts` as string art,
original to this project and carrying no third-party licence. That is the point
of it: nothing to attribute and nothing to re-check if the upstream pack ever
changes its terms.

## Adding your own character

Create a folder here with a `sprite.png` and a `character.json`. Nothing in the
code is specific to these packs — the loader reads the JSON and nothing else, so
any sheet layout works.

```json
{
  "name": "my-character",
  "displayName": "顯示名稱",
  "sheet": "sprite.png",
  "frameWidth": 16,
  "frameHeight": 16,
  "columns": 4,
  "animations": {
    "idle":      { "frames": [0, 8],          "fps": 1.5, "loop": true },
    "walk":      { "frames": [0, 4, 8, 12],   "fps": 8,   "loop": true },
    "cultivate": { "frames": [16, 20, 16, 24], "fps": 8,  "loop": true }
  }
}
```

Frame indices count left-to-right then top-to-bottom, so index = `row * columns + column`.

`idle` and `cultivate` are the two the app actually plays: `idle` continuously,
and `cultivate` for ~900 ms whenever tokens are consumed. `walk` is read but not
yet triggered.

The Ninja Adventure sheets are 64×112 — four columns of direction (down, up,
left, right) by seven rows of frame. That is why the front-facing walk cycle is
`[0, 4, 8, 12]` rather than `[0, 1, 2, 3]`.

Point `character` in `%APPDATA%\TokenTrainer\settings.json` at your folder name,
then rebuild so the pack is copied into the renderer output.
