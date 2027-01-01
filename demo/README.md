# Meridian: Astronaut CMS Demo

A fictional design studio site with a landing page, a journal and a team, all editable with [Astronaut CMS](../README.md).

## Run it

In the repository root:

```sh
npm install
npm run build
npm run dev --workspace demo
```

- **http://localhost:4321/** is the public site.
- **http://cms.localhost:4321/** is the admin. Its edits go straight to the files in `src/`.

To work on the package itself, run `npm run dev` in the repository root as well, which rebuilds it on every change.

## What to look at

- [`src/content.config.ts`](src/content.config.ts): the collections behind the forms, with Markdown and MDX pages, posts that reference team members, a JSON file collection and a singleton.
- [`src/cms.config.ts`](src/cms.config.ts): the blocks of the page editor, whose renderers are in `src/components/`.
- [`astro.config.ts`](astro.config.ts): the integration with local storage and the assistant.
