$env:GEM_HOME="."
# Use the Bundler of the Ruby that builds. Bundler otherwise switches to the version Gemfile.lock
# names, and 2.6.9 fails on Ruby 4.1, which no longer has Pathname::SEPARATOR_PAT.
$env:BUNDLE_VERSION="system"
bundle install --binstubs=../bin --no-cache --standalone=frontend
Remove-Item -Recurse -Force bundle\ruby\3.4.0\bundler\gems\ruby_ast_gen-*\.git* -ErrorAction SilentlyContinue
Remove-Item -Recurse -Force bundle\ruby\3.4.0\cache -ErrorAction SilentlyContinue
Remove-Item -Recurse -Force bundle\ruby\4.0.0\bundler\gems\ruby_ast_gen-*\.git* -ErrorAction SilentlyContinue
Remove-Item -Recurse -Force bundle\ruby\4.0.0\cache -ErrorAction SilentlyContinue
Remove-Item -Recurse -Force bundle\ruby\4.1.0\bundler\gems\ruby_ast_gen-*\.git* -ErrorAction SilentlyContinue
Remove-Item -Recurse -Force bundle\ruby\4.1.0\cache -ErrorAction SilentlyContinue

# Clean up Ruby gems bloat - docs and tests
Get-ChildItem -Path "bundle\ruby\*\gems" -Recurse -Include "test","tests","spec","doc","docs","example","examples" -Directory -ErrorAction SilentlyContinue | Remove-Item -Recurse -Force -ErrorAction SilentlyContinue
Get-ChildItem -Path "bundle\ruby\*\gems" -Recurse -Include "*.md","*.txt","*.gemspec","Rakefile","*.yml","*.yaml" -Exclude "LICENSE*","LICENCE*" -File -ErrorAction SilentlyContinue | Remove-Item -Force -ErrorAction SilentlyContinue

# Clean up documentation in extensions and bundler
Get-ChildItem -Path "bundle\ruby\*\extensions" -Recurse -Include "*.md","*.txt" -Exclude "LICENSE*","LICENCE*" -File -ErrorAction SilentlyContinue | Remove-Item -Force -ErrorAction SilentlyContinue
Get-ChildItem -Path "bundle\ruby\*\bundler" -Recurse -Include "*.md","*.txt" -Exclude "LICENSE*","LICENCE*" -File -ErrorAction SilentlyContinue | Remove-Item -Force -ErrorAction SilentlyContinue

