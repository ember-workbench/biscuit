// A live example: the demo, and the source it runs (imported ?raw, so it cannot drift).
import type { TOC } from '@ember/component/template-only'
import { highlight } from 'docs-app/modifiers/highlight'

export const Example: TOC<{
  Args: { title: string; source: string; language?: string }
  Blocks: { default: [] }
}> = <template>
  <article class="example" data-example>
    <header><strong>{{@title}}</strong> <small class="example-tag">live</small></header>
    <div class="example-demo">{{yield}}</div>
    <details>
      <summary>Source</summary>
      <pre tabindex="0"><code class="language-{{if @language @language 'typescript'}}" {{highlight}}>{{@source}}</code></pre>
    </details>
  </article>
</template>

// A code sample from a file. The file is typechecked against the built packages, and the page
// shows the file itself (imported ?raw), so the sample cannot drift.
export const Sample: TOC<{
  Args: { file: string; source: string; language?: string; note?: string }
}> = <template>
  <figure class="sample" data-sample={{@file}}>
    <figcaption>
      <code>{{@file}}</code>
      <small class="sample-tag" data-kind={{if @note "not-run" "typechecked"}}>{{if @note @note "typechecked"}}</small>
    </figcaption>
    <pre tabindex="0"><code class="language-{{if @language @language 'typescript'}}" {{highlight}}>{{@source}}</code></pre>
  </figure>
</template>
