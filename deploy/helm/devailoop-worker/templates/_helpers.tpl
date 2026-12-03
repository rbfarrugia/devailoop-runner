{{- define "devailoop-worker.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 52 | trimSuffix "-" -}}
{{- end -}}

{{- define "devailoop-worker.fullname" -}}
{{- if .Values.fullnameOverride -}}
{{- .Values.fullnameOverride | trunc 52 | trimSuffix "-" -}}
{{- else if contains (include "devailoop-worker.name" .) .Release.Name -}}
{{- .Release.Name | trunc 52 | trimSuffix "-" -}}
{{- else -}}
{{- printf "%s-%s" .Release.Name (include "devailoop-worker.name" .) | trunc 52 | trimSuffix "-" -}}
{{- end -}}
{{- end -}}

{{- define "devailoop-worker.selectorLabels" -}}
app.kubernetes.io/name: {{ include "devailoop-worker.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end -}}

{{- define "devailoop-worker.labels" -}}
helm.sh/chart: {{ printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" | trunc 63 | trimSuffix "-" }}
{{ include "devailoop-worker.selectorLabels" . }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- end -}}

{{/* The Secret the container reads its settings from: yours, or the one this chart makes. */}}
{{- define "devailoop-worker.secretName" -}}
{{- default (include "devailoop-worker.fullname" .) .Values.existingSecret -}}
{{- end -}}

{{/* The runner and BuildKit are separate pods of the same release; their names and the labels that select them. */}}
{{- define "devailoop-worker.runnerName" -}}
{{- printf "%s-runner" (include "devailoop-worker.fullname" .) -}}
{{- end -}}

{{- define "devailoop-worker.buildkitName" -}}
{{- printf "%s-buildkitd" (include "devailoop-worker.fullname" .) -}}
{{- end -}}

{{- define "devailoop-worker.runnerSelectorLabels" -}}
app.kubernetes.io/name: {{ include "devailoop-worker.name" . }}-runner
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end -}}

{{- define "devailoop-worker.buildkitSelectorLabels" -}}
app.kubernetes.io/name: {{ include "devailoop-worker.name" . }}-buildkitd
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end -}}

{{/* The worker's claim, which the StatefulSet makes from its volumeClaimTemplate "data" and the runner's session pods mount parts of. */}}
{{- define "devailoop-worker.dataClaim" -}}
{{- printf "data-%s-0" (include "devailoop-worker.fullname" .) -}}
{{- end -}}

{{/* True when the claim can be mounted from several nodes, so that session pods need not run on the worker's node. */}}
{{- define "devailoop-worker.sharedClaim" -}}
{{- if has "ReadWriteMany" .Values.persistence.accessModes }}true{{ end -}}
{{- end -}}

{{/* The runner image: the version, and the digest it is pinned by. */}}
{{- define "devailoop-worker.runnerImage" -}}
{{- $i := .Values.runner.image -}}
{{- printf "%s:%s" $i.repository $i.tag -}}{{- if $i.digest }}@{{ $i.digest }}{{ end -}}
{{- end -}}

{{/* The Secret with the registry's credentials: yours, or the one this chart makes. */}}
{{- define "devailoop-worker.runnerSecretName" -}}
{{- default (include "devailoop-worker.runnerName" .) .Values.runner.registry.existingSecret -}}
{{- end -}}

{{/* The registry host the runner pushes to; refuses a release that has none or half a login. */}}
{{- define "devailoop-worker.runnerRegistry" -}}
{{- $r := .Values.runner -}}
{{- if and (not $r.registry.existingSecret) (ne (not (not $r.registry.username)) (not (not $r.registry.password))) }}{{ fail "Set both runner.registry.username and runner.registry.password, or neither." }}{{ end -}}
{{- if and (regexMatch "^v?[0-9]+[.][0-9]+[.][0-9]+" $r.image.tag) (not (semverCompare ">=0.5.0-0" $r.image.tag)) }}{{ fail (printf "runner.image.tag is %s, which predates the Kubernetes backend (and buildctl): use a runner release of 0.5.0 or later, or a main-<sha> / dev build (docs/kubernetes-worker.md, \"Installing the runner with the chart\")" $r.image.tag) }}{{ end -}}
{{- required "runner.registry.host is required with runner.enabled: the registry that holds the images the runner builds (devailoop-agent-base and the Environments), such as registry.example.com" $r.registry.host -}}
{{- end -}}
