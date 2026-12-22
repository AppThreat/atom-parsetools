#!/usr/bin/env bash
# Routes the Maven Central downloads of sbt and scalasem in a CI job through Google's mirror, as
# ci/maven-central-mirror.js does in cdxgen. Maven Central answers the shared runners with 429 at
# times. Coursier caches the files under the mirror's host, where scalasem finds them too.
set -euo pipefail
mirrors="$RUNNER_TEMP/coursier-mirror.properties"
cat > "$mirrors" <<'EOF'
central.from=https://repo1.maven.org/maven2;https://repo.maven.apache.org/maven2
central.to=https://maven-central.storage-download.googleapis.com/maven2
EOF
echo "COURSIER_MIRRORS=$mirrors" >> "$GITHUB_ENV"
