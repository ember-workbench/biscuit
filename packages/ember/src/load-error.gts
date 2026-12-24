// The error state of a list or of a panel: what did not load, why, and a way to try again.
import type { TOC } from '@ember/component/template-only'
import { on } from '@ember/modifier'

// The indentation gives the same white space in the page as when the element was in the
// template of the component that shows it.
export const LoadError: TOC<{
  Args: { text: string; error: Error; onRetry: () => void }
}> = <template>
    <div class="biscuit-state biscuit-state--error" role="alert" data-biscuit-load-error>
          <p>{{@text}} {{@error.message}}</p>
          <button type="button" class="biscuit-button" {{on "click" @onRetry}}>Try again</button>
        </div>
</template>
