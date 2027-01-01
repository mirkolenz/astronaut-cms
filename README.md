<p align="center">
  <img src="https://raw.githubusercontent.com/mirkolenz/astronaut-cms/main/src/brand/logo.png" alt="Astronaut CMS logo" width="160">
</p>

# Astronaut CMS

A Git-native headless CMS built as an Astro integration.
Editors get a visual admin for your content collections, and every change is a commit in your repository.

## Features

- **Zero config:** Add the integration and open `http://cms.localhost:4321` in `astro dev`. Your content collections are found automatically, and local editing needs no OAuth app.
- **Forms from your Zod schemas:** `content.config.ts` drives validation, types and the editor, including `glob()` and `file()` loaders, `reference()` and `image()` fields, and third-party schemas.
- **MDX block editor:** Editors compose pages from text and your own components in a WYSIWYG editor, without writing MDX.
- **Drafts and atomic publishing:** Edits collect in a draft branch, get a preview build, and go live together once reviewed.
- **Git only:** GitHub and GitLab are supported, with no database. The site can stay static, and the admin [deploys on a host of its own](https://mirkolenz.github.io/astronaut-cms/guides/astro-config/#deploying-the-admin).
- **Media library:** Files live in the repository or in an S3-compatible object store, with ready-made `Image` and `Video` components.
- **Multilingual content:** Follows the `i18n` config of Astro.
- **AI agents:** A built-in assistant and [WebMCP](https://webmachinelearning.github.io/webmcp/) let agents edit drafts, but never publish them.

Read the [documentation](https://mirkolenz.github.io/astronaut-cms/) to get started, or try the [demo](demo/README.md).

## Alternatives

Astronaut CMS is made for Astro sites that keep their content in Git.
Other content management systems have a different focus:

- [Apostrophe](https://apostrophecms.com/): database-backed CMS with in-context page editing and enterprise multisite support.
- [CloudCannon](https://cloudcannon.com/): commercial hosted platform with visual editing for many static site generators.
- [Dark Matter](https://getdarkmatter.dev): desktop app for editing local Astro content collections.
- [Decap CMS](https://decapcms.org/): long-established, framework-agnostic Git CMS configured through YAML.
- [EmDash](https://emdashcms.com): full-stack, database-backed Astro CMS in the spirit of WordPress with sandboxed plugins.
- [Keystatic](https://keystatic.com/): Git-based CMS with a TypeScript configuration API.
- [Pages CMS](https://pagescms.org/): hosted Git CMS for GitHub repositories that requires no installation.
- [Spinal](https://spinalcms.com/): commercial Git-based CMS tailored to content marketing teams.
- [StudioCMS](https://studiocms.dev/): Astro-native, database-backed CMS for server-rendered sites with a plugin ecosystem.
- [Sveltia CMS](https://github.com/sveltia/sveltia-cms): modern, faster drop-in replacement for Decap CMS.
- [TinaCMS](https://tina.io/): visual inline editing backed by Git with a GraphQL content API.
