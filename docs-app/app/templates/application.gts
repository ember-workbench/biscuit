import { LinkTo } from '@ember/routing'
import { pages } from 'docs-app/router'
import WorkbenchFooter from 'docs-app/components/workbench-footer'
import GuidePalette from 'docs-app/guide-palette'

/** On phones the contents start collapsed, so the page is not pushed below the fold. */
const WIDE = typeof matchMedia === 'function' && matchMedia('(min-width: 861px)').matches

<template>
  <a class="skip-link" href="#guide-main">Skip to the content</a>
  <header class="guide-header">
    <a class="guide-brand" href="../">
      <img src="./favicon.svg" alt="" width="26" height="26" />
      <strong>Biscuit</strong>
      <span class="guide-tag">Guide</span>
    </a>
    <GuidePalette />
    <nav aria-label="Site">
      <a href="../">Home</a>
      <LinkTo @route="demo">Demo</LinkTo>
      <a href="https://github.com/ember-workbench/biscuit">GitHub</a>
    </nav>
  </header>

  <div class="guide-layout">
    <details class="guide-sidebar" open={{WIDE}}>
      <summary>Contents</summary>
      <nav aria-label="Guide">
        <ul>
          {{#each pages as |group|}}
            <li>
              <span class="guide-group">{{group.title}}</span>
              <ul>
                {{#each group.items as |page|}}
                  <li><LinkTo @route={{page.route}}>{{page.title}}</LinkTo></li>
                {{/each}}
              </ul>
            </li>
          {{/each}}
        </ul>
      </nav>
    </details>

    <main class="guide-main page" id="guide-main" tabindex="-1">{{outlet}}</main>
  </div>

  <WorkbenchFooter />
</template>
