import EmberRouter from '@embroider/router'
import config from 'docs-app/config/environment'

declare global {
  interface Window {
    Prism?: { highlightAll(): void; highlightElement(element: Element): void }
  }
}

export default class Router extends EmberRouter {
  location = config.locationType
  rootURL = config.rootURL

  constructor(...args: ConstructorParameters<typeof EmberRouter>) {
    super(...args)
    // Pages render their code after load; highlight once each page is on screen.
    this.on('routeDidChange', () => requestAnimationFrame(() => window.Prism?.highlightAll()))
  }
}

const group = (title: string, ...items: [route: string, title: string][]) => ({
  title,
  items: items.map(([route, label]) => ({ route, title: label })),
})

export const pages = [
  group(
    'Start',
    ['index', 'What Biscuit is'],
    ['quick-start', 'Quick start'],
    ['concepts', 'Concepts'],
    ['demo', 'Demo'],
    ['copy', 'Copy the source'],
  ),
  group(
    'The runtime',
    ['agents', 'Agents: tools and MCP'],
    ['server', 'The web process'],
    ['worker', 'The worker'],
    ['store', 'The store'],
    ['security', 'Security'],
    ['hosting', 'Hosting recipes'],
  ),
  group(
    'In your app',
    ['ember', 'Ember'],
    ['warp-drive', 'WarpDrive and live updates'],
    ['marquetry', 'Marquetry'],
    ['rails-django', 'Rails and Django'],
  ),
  group(
    'Connectors',
    ['github', 'GitHub'],
    ['slack', 'Slack'],
    ['linear', 'Linear'],
    ['notion', 'Notion'],
    ['benchdog', 'Benchdog'],
    ['kiln', 'Kiln'],
    ['lumberyard', 'Lumberyard'],
    ['write-a-connector', 'Write a connector'],
  ),
]

Router.map(function () {
  for (const g of pages) for (const { route } of g.items) if (route !== 'index') this.route(route)
})
