'use strict';

/**
 * Barrel export for GateTest reporters (including GT-D.13 Bitbucket Code
 * Insights and Azure DevOps PR Status adapters).
 */

const { ConsoleReporter } = require('./console-reporter');
const { JsonReporter } = require('./json-reporter');
const { HtmlReporter } = require('./html-reporter');
const { SarifReporter } = require('./sarif-reporter');
const { GitlabReporter, buildCodeQuality, buildSast } = require('./gitlab-reporter');
const { JunitReporter } = require('./junit-reporter');
const { BitbucketReporter, buildBitbucketCodeInsights } = require('./bitbucket-reporter');
const {
  AzureDevOpsReporter,
  buildAzureDevOpsPrStatus,
  escapeVsoProperty,
  escapeVsoMessage,
  formatAzureDevOpsLogIssue,
  formatAzureDevOpsArtifactUpload,
  formatAzureDevOpsComplete,
  formatAzureDevOpsLoggingCommands,
} = require('./azure-devops-reporter');
const { ComplianceReporter } = require('./compliance-reporter');
const { CraReporter } = require('./cra-reporter');
const { EaaReporter } = require('./eaa-reporter');
const { GithubAnnotationsReporter } = require('./github-annotations-reporter');
const { CiSummaryReporter } = require('./ci-summary-reporter');

module.exports = {
  ConsoleReporter,
  JsonReporter,
  HtmlReporter,
  SarifReporter,
  GitlabReporter,
  buildCodeQuality,
  buildSast,
  JunitReporter,
  BitbucketReporter,
  buildBitbucketCodeInsights,
  AzureDevOpsReporter,
  buildAzureDevOpsPrStatus,
  escapeVsoProperty,
  escapeVsoMessage,
  formatAzureDevOpsLogIssue,
  formatAzureDevOpsArtifactUpload,
  formatAzureDevOpsComplete,
  formatAzureDevOpsLoggingCommands,
  ComplianceReporter,
  CraReporter,
  EaaReporter,
  GithubAnnotationsReporter,
  CiSummaryReporter,
};
