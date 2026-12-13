# frozen_string_literal: true

require_relative "lib/biscuit/version"

Gem::Specification.new do |spec|
  spec.name = "biscuit-ts-rails"
  spec.version = Biscuit::VERSION
  spec.authors = ["Joe Gaudet"]
  spec.email = ["joe@joegaudet.com"]

  spec.summary = "A thin Rails client of the Biscuit server: actions, queries, approvals and connections."
  spec.homepage = "https://ember-workbench.dev/biscuit/"
  spec.license = "MIT"
  spec.required_ruby_version = ">= 3.3"

  spec.metadata["source_code_uri"] = "https://github.com/ember-workbench/biscuit/tree/main/ruby/biscuit-ts-rails"
  spec.metadata["bug_tracker_uri"] = "https://github.com/ember-workbench/biscuit/issues"
  spec.metadata["changelog_uri"] = "https://github.com/ember-workbench/biscuit/blob/main/ruby/biscuit-ts-rails/CHANGELOG.md"
  spec.metadata["rubygems_mfa_required"] = "true"

  spec.files = Dir["lib/**/*.rb", "sig/**/*.rbs", "LICENSE", "README.md", "CHANGELOG.md"]
  spec.require_paths = ["lib"]

  # The client uses net/http, json and openssl of Ruby. Rails gives the Railtie and the concern.
  spec.add_dependency "railties", ">= 7.1", "< 9"
end
