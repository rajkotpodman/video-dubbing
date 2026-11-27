import { themes as prismThemes } from 'prism-react-renderer';
import type { Config } from '@docusaurus/types';
import type * as Preset from '@docusaurus/preset-classic';

// Read version from root package.json
import * as fs from 'fs';
import * as path from 'path';

const rootPackageJson = JSON.parse(
  fs.readFileSync(path.resolve(__dirname, '../package.json'), 'utf8'),
);
const appVersion = rootPackageJson.version;

// This runs in Node.js - Don't use client-side code here (browser APIs, JSX...)

const config: Config = {
  // Keep site title as the brand name: page titles carry their own keywords so "Page Title | Site Name" does not repeat them
  title: 'Video Dubbing',
  tagline: 'Make every frame speak beautifully',
  favicon: 'img/favicon.ico',

  // Set the production url of your site here
  url: 'https://rajkotpodman.github.io',
  // Set the /<baseUrl>/ pathname under which your site is served
  // For GitHub pages deployment, it is often '/<projectName>/'
  baseUrl: '/video-dubbing/',

  // GitHub pages deployment config.
  // If you aren't using GitHub pages, you don't need these.
  organizationName: 'rajkotpodman', // Usually your GitHub org/user name.
  projectName: 'video-dubbing', // Usually your repo name.

  onBrokenLinks: 'throw',
  onBrokenMarkdownLinks: 'warn',

  // Custom fields to expose app version to components
  customFields: {
    appVersion,
  },

  // Even if you don't use internationalization, you can use this field to set
  // useful metadata like html lang. For example, if your site is Chinese, you
  // may want to replace "en" with "zh-Hans".
  i18n: {
    defaultLocale: 'zh-Hans',
    locales: ['zh-Hans'],
  },

  plugins: [
    [
      '@docusaurus/plugin-client-redirects',
      {
        // Redirects for legacy paths after site restructuring to preserve SEO equity of indexed pages
        redirects: [
          { from: '/configuration/models', to: '/guides/engines/models' },
          {
            from: '/configuration/translation-services',
            to: '/guides/translation/overview',
          },
          { from: '/configuration/settings', to: '/advanced/storage' },
          { from: '/advanced/build-addon', to: '/development' },
          {
            from: '/tasks/audio-video-to-subtitle',
            to: '/features/subtitle-generation',
          },
          {
            from: '/tasks/subtitle-translation',
            to: '/features/subtitle-translation',
          },
          { from: '/tasks/batch-processing', to: '/intro/quickstart' },
        ],
      },
    ],
  ],

  presets: [
    [
      'classic',
      {
        docs: {
          sidebarPath: './sidebars.ts',
          // Please change this to your repo.
          // Remove this to remove the "edit this page" links.
          editUrl:
            'https://github.com/rajkotpodman/video-dubbing/tree/main/docs/',
          routeBasePath: '/', // Serve docs at the site root
        },
        blog: false, // Blog feature not needed
        theme: {
          customCss: './src/css/custom.css',
        },
      } satisfies Preset.Options,
    ],
  ],

  themeConfig: {
    image: 'img/icon.png',
    metadata: [
      {
        name: 'keywords',
        content:
          'video to subtitle,subtitle generator,subtitle translation,AI dubbing,voice cloning,video to text,speech to text,subtitle burn-in,SRT,whisper,open source free,Video Dubbing,video-dubbing',
      },
      { property: 'og:type', content: 'website' },
    ],
    navbar: {
      title: 'Video Dubbing',
      logo: {
        alt: 'Video Dubbing Logo',
        src: 'img/icon.png',
      },
      items: [
        {
          type: 'docSidebar',
          sidebarId: 'docsSidebar',
          position: 'left',
          label: 'Docs',
        },
        {
          to: '/download',
          label: 'Download',
          position: 'left',
        },
        {
          to: '/development',
          label: 'Development',
          position: 'left',
        },
        {
          to: '/changelog',
          label: 'Changelog',
          position: 'left',
        },
        {
          to: '/faq',
          label: 'FAQ',
          position: 'left',
        },
        {
          href: 'https://github.com/rajkotpodman/video-dubbing',
          label: 'GitHub',
          position: 'right',
        },
      ],
    },
    footer: {
      style: 'dark',
      links: [
        {
          title: 'Docs',
          items: [
            {
              label: 'Docs',
              to: '/',
            },
            {
              label: 'Download',
              to: '/download',
            },
            {
              label: 'FAQ',
              to: '/faq',
            },
            {
              label: 'Code signing policy',
              to: '/code-signing-policy',
            },
          ],
        },
        {
          title: 'Community',
          items: [
            {
              label: 'Report Issues',
              href: 'https://github.com/rajkotpodman/video-dubbing/issues',
            },
          ],
        },
        {
          title: 'More',
          items: [
            {
              label: 'GitHub',
              href: 'https://github.com/rajkotpodman/video-dubbing',
            },
            {
              label: 'Sponsorship',
              to: '/sponsorship',
            },
          ],
        },
      ],
      copyright: `Copyright © ${new Date().getFullYear()} Video Dubbing. Built with Docusaurus.`,
    },
    prism: {
      theme: prismThemes.github,
      darkTheme: prismThemes.dracula,
    },
  } satisfies Preset.ThemeConfig,
};

export default config;
