import Application from '@ember/application'
import compatModules from '@embroider/virtual/compat-modules'
import Resolver from 'ember-resolver'
import loadInitializers from 'ember-load-initializers'
import config from 'docs-app/config/environment'
// The search palette is a Joinery component: it needs the Joinery tokens and styles.
import '@ember-joinery/ember/tokens.css'
import '@ember-joinery/ember/joinery.css'
// The optional stylesheet of the Biscuit components.
import '@biscuit-ts/ember/styles/biscuit.css'
import './styles/guide.css'
import './styles/workbench-footer.css'
import './styles/workbench-guide.css'

export default class App extends Application {
  modulePrefix = config.modulePrefix
  podModulePrefix = config.podModulePrefix
  Resolver = Resolver.withModules(compatModules)
}

loadInitializers(App, config.modulePrefix, compatModules)
