import { defineCollection, defineComponent, definePage } from "astronaut-cms/config";
import { z } from "astro/zod";
import {
  Sparkles,
  LayoutGrid,
  Star,
  MousePointerClick,
  Quote as QuoteIcon,
  Image as ImageIcon,
  Images,
  Building2,
  ChartColumn,
} from "lucide-react";

// A small, curated palette of blocks. Editors compose pages by inserting these
// and filling short forms, so the set stays intentionally tight: a hero, a
// feature grid, a call to action, a pull quote, a captioned figure, and a
// gallery. Each block names the `.astro` component that renders it, which every
// MDX body then uses by name, with the schema's defaults applied.
//
// A block whose props name an asset or a link takes the function form and reads
// `image` / `file` / `link` off the helpers it is handed,
// exactly as a collection schema reads `image` off astro's.
// The rest declare their props directly.
export const components = {
  Hero: defineComponent({
    props: ({ image, link }) =>
      z.object({
        eyebrow: z.string().optional(),
        title: z.string(),
        subtitle: z.string().optional(),
        image: image().optional(),
        ctaText: z.string().optional().meta({ title: "Button text", group: "Button" }),
        ctaHref: link().optional().meta({ title: "Button link", group: "Button" }),
      }),
    component: "@/components/Hero.astro",
    label: "Hero",
    description: "A large page opener with a headline, an image and a button.",
    icon: Sparkles,
  }),

  FeatureGrid: defineComponent({
    props: z.object({
      title: z.string().optional(),
    }),
    children: {
      Feature: defineComponent({
        props: z.object({
          title: z.string(),
          icon: z.enum(["compass", "layers", "pen", "spark"]).default("compass"),
        }),
        children: "markdown",
        component: "@/components/Feature.astro",
        label: "Feature",
        icon: Star,
      }),
    },
    component: "@/components/FeatureGrid.astro",
    label: "Feature Grid",
    description: "A grid of features, each with an icon and a short text.",
    icon: LayoutGrid,
  }),

  CallToAction: defineComponent({
    props: ({ link }) =>
      z.object({
        title: z.string(),
        text: z.string().optional(),
        buttonText: z.string().meta({ title: "Button text" }),
        buttonHref: link().meta({ title: "Button link" }),
      }),
    component: "@/components/CallToAction.astro",
    label: "Call to Action",
    description: "A closing prompt with a button.",
    icon: MousePointerClick,
  }),

  Quote: defineComponent({
    props: z.object({
      text: z.string(),
      author: z.string(),
      role: z.string().optional(),
    }),
    component: "@/components/Quote.astro",
    label: "Quote",
    description: "A pull quote with its author.",
    icon: QuoteIcon,
  }),

  Figure: defineComponent({
    props: ({ image }) =>
      z.object({
        src: image(),
        alt: z.string().default(""),
        caption: z.string().optional(),
      }),
    component: "@/components/Figure.astro",
    label: "Figure",
    description: "An image with a caption.",
    icon: ImageIcon,
  }),

  // A list of objects, edited in place as a card per image.
  Gallery: defineComponent({
    props: ({ image }) =>
      z.object({
        images: z.array(z.object({ src: image(), alt: z.string() })).min(1),
      }),
    component: "@/components/Gallery.astro",
    label: "Gallery",
    description: "A grid of images.",
    icon: Images,
  }),
};

// The team page lists members in the order of `src/data/team.json`.
export const collections = {
  posts: defineCollection({
    label: "Blog",
    description: "Articles from the studio.",
    preview: "/blog/{id}/",
    titleField: "title",
  }),
  team: defineCollection({
    sort: { by: "file" },
    description: "The people on the about page.",
    titleField: "name",
  }),
  studio: defineCollection({
    label: "Studio",
    description: "Contact details shown in the footer.",
    icon: Building2,
  }),
};

// The sidebar's own entries: a page of the site rendered in the admin, and the site itself.
export const sidebar = {
  stats: definePage({
    label: "Statistics",
    icon: ChartColumn,
    component: "@/admin/stats/Page.tsx",
    handler: "@/admin/stats/handler.ts",
  }),
};
