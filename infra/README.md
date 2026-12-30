# QRavn infrastructure

Infrastructure as code for hosting the QRavn redirect resolver, and notes on
the existing Static Web App.

| File | Purpose |
| --- | --- |
| `resolver.bicep` | Azure Container Apps environment + resolver app (Consumption, scale to zero). |
| `provision-resolver.ps1` | One-off bootstrap: registers the provider, creates the resource group, deploys `resolver.bicep`. |
| `provision-swa.ps1` | Existing bootstrap for the Azure Static Web App (`qravn-web`). |

The GitHub workflow `.github/workflows/deploy-resolver.yml` builds the image,
pushes it to GitHub Container Registry, and deploys it on every push to `main`
that touches `services/resolver/**` or `infra/**` - but only once you opt in by
setting the `AZURE_ACA_ENABLED` repository variable to `true`.

---

## The point of this design: zero cost at idle

QRavn is promised to users as free. The web app already runs on Azure Static
Web Apps Free tier at 0 NOK. The redirect resolver must not change that. The
hard requirement, verbatim:

> "use ACA on Azure for hosting, set zero instances in idle time for test period
> - running cost without users should be zero."

This design makes idle cost **genuinely zero**, not "nearly zero". Below is the
line-by-line defence.

### What is provisioned, and what it bills at idle

| Resource | Billed while idle (no traffic)? | Why |
| --- | --- | --- |
| Container Apps **environment** (Consumption plan) | **No** | The Consumption plan is serverless: "paying only for resources that your apps use." There is no per-hour environment/management fee, unlike a Dedicated/workload-profile plan. |
| Container **app** (`minReplicas: 0`) | **No** | With zero traffic the app scales to zero replicas. Per Microsoft: "When a revision is scaled to zero replicas, no resource consumption charges are incurred." No replicas = no vCPU-seconds, no GiB-seconds. No requests = no request charges. |
| Log Analytics workspace | **Not provisioned** | The environment omits `appLogsConfiguration` (equivalent to `--logs-destination none`), so there is no workspace and nothing ingests logs or bills per GB. |
| Azure Container Registry | **Not provisioned** | Deliberately avoided. ACR Basic is a fixed ~USD 0.167/day (~USD 5/month) charge billed regardless of pulls - that alone would break the requirement. Images live in GitHub Container Registry (ghcr.io), free for this private repo. |
| Public HTTPS ingress / FQDN | **No** | The ingress endpoint carries no standing charge on Consumption; you pay only for requests and the compute they trigger, both zero at idle. |
| Outbound bandwidth | **No** | Idle means no traffic, so no egress. Inbound is always free; the first 100 GB/month of outbound is free (see below). |

**Definitive answer: with no users, this resolver bills nothing.** The only
resources that exist are the Container Apps environment and the app, and both
are on the Consumption plan where an idle, scaled-to-zero app has no meter
running. There is no registry, no Log Analytics workspace, and no
always-on/Dedicated infrastructure anywhere in the template.

### The registry decision: ghcr.io, not ACR

Azure Container Registry Basic costs a **fixed ~USD 5/month per registry, billed
whether or not any image is pulled**. Provisioning it would put the project at
~USD 5/month at idle - a direct violation of the zero-cost promise.

GitHub Container Registry (`ghcr.io`) is free for this repository. Azure
Container Apps supports pulling from non-ACR registries; for a private image you
supply registry credentials, which the template stores as a **secret reference**
(`passwordSecretRef`) - never as a literal in the template. The credential is a
GitHub Personal Access Token (classic) with the `read:packages` scope (or a
fine-grained token with Packages: read).

Trade-off, stated honestly: Microsoft's cold-start guidance recommends a
registry *close to* the environment (a same-region ACR, or a Premium registry
with global distribution) to speed image pulls. ghcr.io is outside Azure, so the
image is pulled over the internet on a cold start. For this small Node image the
extra pull time is a few seconds at most, and it only affects the *first*
request after idle. Paying ~USD 5/month every month to shave a few seconds off
an occasional cold start is the wrong trade for a free product, so ghcr.io wins.

### The logs decision: none

The Container Apps environment is created with **no logs destination**. An idle
app therefore ingests nothing and cannot accrue a Log Analytics bill. The
console log stream (`az containerapp logs show`) is still available on demand for
live debugging. If you later want persistent logs, prefer Azure Monitor with a
tightly scoped diagnostic setting, or a Log Analytics workspace with a daily cap,
and re-check the idle-cost math - see "What would break zero cost" below.

---

## What a request actually costs once traffic starts

Billing on the Consumption plan has two meters plus the free monthly grant
(per subscription):

| Meter | Approx. rate (USD, list) | Free grant per month |
| --- | --- | --- |
| vCPU-seconds (active) | ~$0.000024 / vCPU-second | first **180,000** vCPU-seconds |
| GiB-seconds | ~$0.000003 / GiB-second | first **360,000** GiB-seconds |
| HTTP requests | ~$0.40 / million | first **2,000,000** requests |

Rates are list prices and vary by region/currency; always confirm on the
[Container Apps pricing page](https://azure.microsoft.com/pricing/details/container-apps/).
Free usage does not appear on your bill; you are charged only above the grants.

**This app runs at 0.25 vCPU / 0.5 GiB**, so one running replica consumes 0.25
vCPU-seconds and 0.5 GiB-seconds per second of runtime. Turning the free grant
into runtime:

- 180,000 vCPU-seconds / 0.25 = **720,000 replica-seconds = 200 replica-hours**
  of vCPU headroom per month, free.
- 360,000 GiB-seconds / 0.5 = **720,000 replica-seconds = 200 replica-hours** of
  memory headroom per month, free.

So the free grant alone covers roughly **200 hours (~8 days) of continuous
single-replica runtime every month at no charge** - and the app only runs while
it is actually handling requests, scaling back to zero in between. A test
period with light, bursty traffic stays comfortably inside the free grant, and
well under 2,000,000 requests. In practice the test period cost is **0**, and
the idle cost is **exactly 0** because no meter runs when there are no replicas.

Bandwidth: inbound is free; the first **100 GB/month** of outbound internet data
transfer is free
([bandwidth pricing](https://azure.microsoft.com/pricing/details/bandwidth/)).
Redirect expansion produces small JSON responses and lightweight outbound
HEAD/GET probes, so egress is negligible and zero at idle.

---

## The cold-start trade-off

`minReplicas: 0` is the whole point, and it has one cost that is **not** money:
latency on the first request after the app has been idle. When the app is scaled
to zero, the next request triggers a **cold start** - "the time-consuming
process of pulling your container image, provisioning resources, and starting
your application code"
([cold start docs](https://learn.microsoft.com/azure/container-apps/cold-start)).

For this small image expect **a few seconds** on a cold first request (roughly
2-10s, occasionally more when the image is pulled fresh from ghcr.io); warm
requests respond normally. Microsoft does not publish a guaranteed cold-start
figure. Mitigations already applied here: a small image (multi-stage,
non-root), 0.25 vCPU/0.5 GiB, and a Startup probe that allows up to ~30s for the
process to come up so a slow boot is not killed. The web app should show a
"checking..." state and, if needed, retry once on the first call.

Raising `minReplicas` to 1 would remove the cold start but would keep one
replica always running and **bill continuously** (at the reduced *idle* rate,
~$0.000003/vCPU-second plus memory, roughly a few USD/month) - which breaks the
zero-idle-cost requirement. Cold start is the deliberate, accepted trade.

---

## How to verify zero spend yourself

A "it's free" claim you cannot check is worthless. Verify it directly, easiest
first.

**1. Prove no billed-at-idle resource even exists.** The strongest check is that
the resource group contains only the Container Apps environment and the app -
no Azure Container Registry, no Log Analytics workspace:

```powershell
az resource list --resource-group rg-qravn `
  --query "[].{name:name, type:type}" -o table
```

Expected: `qravn-web` (the Static Web App, Free tier),
`qravn-resolver-env` (Microsoft.App/managedEnvironments), and
`qravn-resolver` (Microsoft.App/containerApps). If you ever see a
`Microsoft.ContainerRegistry/registries` or `Microsoft.OperationalInsights/workspaces`
here, something has been added that can bill at idle.

**2. Azure portal - actual cost.** Open the `rg-qravn` resource group ->
**Cost Management** -> **Cost analysis** -> set the period to the current month
and group by **Resource**. An idle month shows nothing for the Container Apps
resources. See
[Start analyzing costs](https://learn.microsoft.com/azure/cost-management-billing/costs/quick-acm-cost-analysis).
Both resources are tagged `project=qravn` and `component=redirect-resolver`, so
you can also group or filter by the `project` or `component` tag.

**3. Set a safety net.** Create a **Budget** with an alert at a low threshold
(for example USD 1) on `rg-qravn` so any unexpected charge emails you
immediately.

**4. (Optional) Cost figure from the CLI.** The `az costmanagement query`
command needs the Cost Management extension
(`az extension add --name costmanagement`) and works on most, but not all,
subscription types:

```powershell
az costmanagement query `
  --type ActualCost `
  --timeframe MonthToDate `
  --scope "/subscriptions/<SUB_ID>/resourceGroups/rg-qravn"
```

An idle month returns zero rows (or zero cost) for the Container Apps resources.

---

## What would break the zero-cost property later

Keep these in mind; each one turns "free at idle" into "billed at idle":

- **Raising `minReplicas` above 0.** An always-on replica bills continuously.
  This is the single most important line in `resolver.bicep`; it is capped to 0
  by a parameter constraint on purpose.
- **Adding an Azure Container Registry.** ACR Basic is ~USD 5/month flat. Stay on
  ghcr.io.
- **Adding a Log Analytics workspace and letting the app log at volume.** Ingestion
  bills per GB. This template ships with logs destination `none`.
- **Switching the environment to a Dedicated / workload-profile plan.** Dedicated
  profiles bill for provisioned instances even when apps are idle.
- **Enabling always-on features** such as dedicated/minimum instances, VNet
  integration with managed resources, private endpoints, or zone redundancy that
  provisions standing infrastructure.
- **Sustained real traffic** beyond the monthly free grants (180,000
  vCPU-seconds, 360,000 GiB-seconds, 2,000,000 requests) or beyond 100 GB/month
  outbound. This is success, not a mistake, but it is no longer zero - the
  `maxReplicas: 3` cap keeps any spike or abuse bounded.

---

## Custom domains on Cloudflare

Target hostnames:

- Web frontend: `https://qravn.salnikov.no` (canonical)
- Web frontend, legacy: `https://qravn.isainative.dev` - still bound and serving
  the same build, which hands browser visitors over to the canonical hostname.
  See [Moving the web hostname](#moving-the-web-hostname).
- Resolver API: `https://qravn-api.isainative.dev`

The hostnames are configurable. Leave the parameters and repository variables
empty for a deployment with no custom domain.

| Setting | Value |
| --- | --- |
| Bicep parameters | `webCustomHostname`, `resolverCustomHostname`, `resolverCorsAllowedOrigins` |
| Resolver script parameters | `-WebCustomHostname`, `-ResolverCustomHostname`, `-ResolverCorsAllowedOrigins` |
| Static Web Apps script parameter | `-CustomHostname` |
| GitHub repository variables | `WEB_CUSTOM_HOSTNAME`, `RESOLVER_CUSTOM_HOSTNAME`, `RESOLVER_CORS_ALLOWED_ORIGINS`, `VITE_RESOLVER_URL` |

### Cloudflare DNS records to create

The records live in two zones. Keep every CNAME record **DNS-only** (grey
cloud) for Azure validation, certificate issuance, and managed certificate
renewal.

`salnikov.no` zone - the canonical web hostname:

| Type | Name | Value / target | TTL | Proxy status |
| --- | --- | --- | --- | --- |
| CNAME | `qravn` | `gentle-mushroom-007600b03.7.azurestaticapps.net` | Auto | DNS-only (grey cloud) |

`isainative.dev` zone - the resolver API and the legacy web hostname:

| Type | Name | Value / target | TTL | Proxy status |
| --- | --- | --- | --- | --- |
| CNAME | `qravn` | `gentle-mushroom-007600b03.7.azurestaticapps.net` | Auto | DNS-only (grey cloud) |
| CNAME | `qravn-api` | `qravn-resolver.victoriouscoast-8a38643f.westeurope.azurecontainerapps.io` | Auto | DNS-only (grey cloud) |
| TXT | `asuid.qravn-api` | `5BFCC063D1C3C26567C5CE072026BB5CE03258385AE700DF177521A0BEF0DA62` | Auto | DNS-only (TXT is never proxied) |
| CAA | `@` | `0 issue "digicert.com"` | Auto | DNS-only (only needed if restrictive CAA records do not already allow DigiCert) |

CAA as checked on 30 December 2026: `isainative.dev` publishes CAA records that
include `digicert.com`, so Azure managed certificate issuance is not blocked
there. `salnikov.no` publishes no CAA records, so any CA may issue for it.

### Why Cloudflare must be DNS-only here

Cloudflare says proxied records route HTTP/HTTPS through Cloudflare and DNS-only
records return the origin target directly. It also says records that prove domain
ownership, including CNAME verification records, should not be proxied. Azure
Container Apps is stricter: for subdomains, the CNAME must map directly to the
generated `azurecontainerapps.io` name, and intermediate values such as
Cloudflare block certificate issuance and renewal. Azure Static Web Apps also
requires the custom domain to be publicly resolvable to the Static Web App for
automatic certificate renewal.

If the orange cloud is left on, expect Azure validation to fail, the Container
Apps certificate to stay unissued or unrenewable, or HTTPS to fail later at
renewal. The symptom is Azure custom-domain validation or certificate status not
reaching `Secured` even though the hostname appears to resolve in a browser.

Set Cloudflare SSL/TLS mode to **Full (strict)** for the zone. With DNS-only
records Cloudflare is not in the request path for these hostnames, but this keeps
the zone safe if a record is ever proxied later. Do not use **Flexible**:
Cloudflare documents Flexible as HTTPS from visitor to Cloudflare but HTTP from
Cloudflare to the origin, which removes end-to-end TLS and is wrong for Azure
origins that already serve valid HTTPS certificates. Cloudflare Universal SSL
covers the root domain and first-level subdomains on a full setup, so it covers
`qravn.salnikov.no`, `qravn.isainative.dev` and `qravn-api.isainative.dev`. It
does not cover deeper names such as `x.qravn.salnikov.no`, which are not used
here.

### Azure commands after Cloudflare DNS exists

First verify DNS from a terminal:

```powershell
Resolve-DnsName qravn.salnikov.no -Type CNAME
Resolve-DnsName qravn-api.isainative.dev -Type CNAME
Resolve-DnsName asuid.qravn-api.isainative.dev -Type TXT
```

Then bind the web domain:

```powershell
az staticwebapp hostname set `
  --name qravn-web `
  --resource-group rg-qravn `
  --hostname qravn.salnikov.no `
  --validation-method cname-delegation
```

Bind the resolver API domain and let Container Apps create the free managed
certificate. **Allow plain HTTP first, and turn it back off afterwards** - see
the warning below:

```powershell
az containerapp ingress update `
  --name qravn-resolver `
  --resource-group rg-qravn `
  --allow-insecure

az containerapp hostname add `
  --name qravn-resolver `
  --resource-group rg-qravn `
  --hostname qravn-api.isainative.dev

az containerapp hostname bind `
  --name qravn-resolver `
  --resource-group rg-qravn `
  --environment qravn-resolver-env `
  --hostname qravn-api.isainative.dev `
  --validation-method HTTP

az containerapp ingress update `
  --name qravn-resolver `
  --resource-group rg-qravn `
  --allow-insecure false
```

> **A managed certificate cannot be issued while the ingress is HTTPS-only.**
> Container Apps validates with an ACME HTTP-01 challenge, and `allowInsecure:
> false` makes the ingress answer *every* plain-HTTP request with a 301 -
> including the challenge. Issuance then sits in `Pending` for half an hour and
> `hostname bind` finally reports `CertificateProvisioningError: Certificate is
> not in succeeded provisioning state`. Nothing in the error mentions HTTP.
>
> Allow insecure traffic for the length of the binding and turn it off again
> immediately after; the certificate stays valid, and renewals are handled by
> the platform without reopening HTTP. `--validation-method CNAME` does not
> avoid this - the CNAME proves ownership, but the certificate itself is still
> issued over HTTP-01.
>
> Azure Static Web Apps needs no equivalent workaround: `cname-delegation`
> validates off the CNAME alone. Its first `hostname set` can still report
> `Failed`; delete the hostname and add it again, and it validates.

The idempotent scripts can do the same when DNS is ready:

```powershell
./infra/provision-swa.ps1 -CustomHostname qravn.salnikov.no
./infra/provision-resolver.ps1 `
  -WebCustomHostname qravn.salnikov.no `
  -ResolverCustomHostname qravn-api.isainative.dev `
  -ResolverCorsAllowedOrigins "https://qravn.salnikov.no,https://qravn.isainative.dev,https://gentle-mushroom-007600b03.7.azurestaticapps.net,http://localhost:5173,http://localhost:4173,http://127.0.0.1:5173,http://127.0.0.1:4173"
```

Verify:

```powershell
az staticwebapp hostname list `
  --name qravn-web `
  --resource-group rg-qravn `
  -o table

az containerapp hostname list `
  --name qravn-resolver `
  --resource-group rg-qravn `
  -o table

Invoke-WebRequest https://qravn.salnikov.no
Invoke-WebRequest https://qravn-api.isainative.dev/healthz
```

### Safe cutover order for CORS and CSP

Keep both the old and new origins working during the transition.

1. Add the Cloudflare DNS records above with grey-cloud DNS-only status.
2. Bind `qravn-api.isainative.dev` in Azure Container Apps and verify
   `https://qravn-api.isainative.dev/healthz`.
3. Configure resolver CORS to allow every web origin:

   ```powershell
   gh variable set RESOLVER_CORS_ALLOWED_ORIGINS `
     --repo webmaxru/qravn `
     --body "https://qravn.salnikov.no,https://qravn.isainative.dev,https://gentle-mushroom-007600b03.7.azurestaticapps.net,http://localhost:5173,http://localhost:4173,http://127.0.0.1:5173,http://127.0.0.1:4173"
   ```

   The live Container App can be updated immediately without widening to a
   wildcard:

   ```powershell
   az containerapp update `
     --name qravn-resolver `
     --resource-group rg-qravn `
     --set-env-vars CORS_ALLOWED_ORIGINS="https://qravn.salnikov.no,https://qravn.isainative.dev,https://gentle-mushroom-007600b03.7.azurestaticapps.net,http://localhost:5173,http://localhost:4173,http://127.0.0.1:5173,http://127.0.0.1:4173"
   ```

4. Bind `qravn.salnikov.no` in Azure Static Web Apps and verify the site.
5. Only after the API custom domain works over HTTPS, move the web build to it:

   ```powershell
   gh variable set VITE_RESOLVER_URL `
     --repo webmaxru/qravn `
     --body "https://qravn-api.isainative.dev"
   ```

6. Run the **Deploy Web** workflow or push a normal web change. The build runs
   `apps/web/scripts/inject-resolver-csp.mjs`, which injects only the origin of
   `VITE_RESOLVER_URL` into `connect-src`. If `VITE_RESOLVER_URL` is changed
   before the API hostname works, online mode fails in the browser with a CSP or
   network error.
7. After the new web hostname is fully live, the old Static Web Apps origin can
   remain in CORS for a cooling-off period, then be removed deliberately.

### Moving the web hostname

On 30 December 2026 the web frontend moved from `qravn.isainative.dev` to
`qravn.salnikov.no`. The resolver API did not move.

1. `qravn` CNAME added to the `salnikov.no` zone, DNS-only, pointing at the
   Static Web App's generated hostname.
2. `qravn.salnikov.no` bound with `az staticwebapp hostname set` (see above).
   `qravn.isainative.dev` stays bound alongside it. The Free plan allows two
   custom domains, so both slots are now in use.
3. `https://qravn.salnikov.no` added to `RESOLVER_CORS_ALLOWED_ORIGINS` and to
   the live Container App, with `https://qravn.isainative.dev` kept.
   `WEB_CUSTOM_HOSTNAME` set to `qravn.salnikov.no`; the resolver deploy
   refuses to run if that origin is missing from the allowlist.
4. Canonical links, Open Graph, JSON-LD, `robots.txt`, `sitemap.xml` and
   `llms*.txt` all name `qravn.salnikov.no`.

The old hostname is **not** redirected at the server, and `qravn.salnikov.no`
must not be set as the Static Web App's
[default domain](https://learn.microsoft.com/azure/static-web-apps/custom-domain-default)
while it is serving anyone. Either would answer `/sw.js` on the old hostname
with a redirect, and browsers treat a redirected service worker script as a
failed update: every earlier visitor would keep running whatever build their
service worker had cached, indefinitely. A Cloudflare redirect rule on the old
record has the same effect.

Instead the old hostname serves the same build, so its service workers update
as usual, and the app then moves the page across itself
(`apps/web/src/lib/canonicalOrigin.ts`), keeping path, query and fragment. It
stays put when offline, because the new origin has nothing cached yet, and
inside an installed app, which would otherwise fall out of its window.

Retiring `qravn.isainative.dev` later means removing its Static Web Apps
binding, its CNAME and its CORS origin together. Copies installed from it
would then stop updating and lose online mode, so do it deliberately.

---

## Deploying (manual steps for the user)

Nothing here deploys automatically or creates billed resources on its own. You
opt in explicitly.

### Prerequisites

- Azure CLI signed in (`az login`) to the target subscription.
- The `services/resolver/` service exists with its `Dockerfile` (built by the
  resolver service work).
- A way for the Container App to pull the image on cold start. This project uses
  a **private `ghcr.io` package plus a classic PAT with `read:packages`** stored
  as the `GHCR_PULL_TOKEN` secret. A public package (no credential) also works.
  See step 3 below for the trade-off and the expiry risk.

### Option A - GitHub Actions (recommended, continuous deployment)

**Steps 1 and 2 are already done.** The OIDC identity exists and the three Azure
secrets are set, so only step 3 remains.

1. ~~**Create an Azure AD app + federated credential for OIDC**~~ - **done.**
   App `qravn-github-deploy` (client id `bbf5937e-3daf-49f3-a3ce-c64d5706a07f`)
   has a service principal and federated credentials for this repository on
   `main`, issuer `https://token.actions.githubusercontent.com`, audience
   `api://AzureADTokenExchange`. It holds **Contributor scoped to `rg-qravn`
   only** - not subscription-wide. See
   [Connect from Azure with OpenID Connect](https://learn.microsoft.com/azure/developer/github/connect-from-azure-openid-connect).
   There is no client secret to rotate or leak; the workflow exchanges a
   short-lived GitHub OIDC token at run time.

   > **Trap worth knowing.** GitHub presents the subject
   > `repo:webmaxru@1560278/qravn@1312680270:ref:refs/heads/main` - with
   > **numeric owner and repository ids**, not the documented
   > `repo:OWNER/NAME:ref:refs/heads/main` form. A credential registered with
   > only the documented form fails with `AADSTS700213: No matching federated
   > identity record found for presented assertion subject`. Both subjects are
   > registered here (`github-main` and `github-main-immutable`), so either
   > format works. If you ever see AADSTS700213, read the exact subject out of
   > the error and register that verbatim rather than assuming the docs' shape.
2. ~~**Set repository secrets**~~ - **done for the OIDC trio.**
   `AZURE_CLIENT_ID`, `AZURE_TENANT_ID` and `AZURE_SUBSCRIPTION_ID` are set.
   These are identifiers rather than credentials; they are stored as secrets by
   convention, and alone they grant nothing without the federated trust above.
3. **Chosen: private package + a `read:packages` PAT.**
   The image lands in `ghcr.io`, and a Container App needs to pull it on every
   cold start - after the ephemeral `GITHUB_TOKEN` from the build job is long
   gone. Two options existed:

   - **Public package (no standing credential).** Set the package's visibility to
     public in GitHub (**Package settings -> Change visibility**); a public image
     needs no pull credential at all. GitHub has **no REST or GraphQL endpoint
     for this** - the Packages API covers metadata, delete and restore only - so
     it is a manual UI action and cannot be scripted.
   - **Private package (selected).** Create a classic PAT with **`read:packages`
     only** and set it as the `GHCR_PULL_TOKEN` secret. `resolver.bicep` stores
     it as a Container App secret and references it by name, never as a literal.

   **The pull credential is a liveness dependency, not just a deploy input.**
   Because `minReplicas` is 0, the app is re-pulled whenever it scales up from
   zero - not only when it is deployed. If the PAT expires or is revoked, the
   resolver stops coming back up, silently, potentially months after the last
   green workflow run. Mitigations in place:

   - Create the PAT with **no expiration** (or diary its rotation), and grant it
     `read:packages` and nothing else.
   - The workflow **verifies the credential can actually pull the just-pushed
     image** (`Verify the image is pullable with the stored credential`) before
     it deploys, so an expired token fails fast with a named cause.
   - The registry username is `github.repository_owner`, **not** `github.actor`:
     the PAT belongs to the owner, so a run triggered by anyone else (Dependabot,
     a collaborator) must not store their login against the owner's token.

   Either way the workflow polls `/healthz` after deploying and **fails loudly**
   if the app never serves, so a pull failure cannot pass as a green deploy.

   Then set repository variable `AZURE_ACA_ENABLED` to `true` (mirrors how
   `deploy-web.yml` is gated on `AZURE_SWA_ENABLED`). Optionally set
   `AZURE_RESOURCE_GROUP` to override the default `rg-qravn`.

   Leaving `AZURE_ACA_ENABLED` unset is deliberate and safe: the resolver
   revision cannot start until the image can be pulled, so nothing runs and
   nothing bills.

   **How to confirm visibility without any token.** GHCR issues an anonymous
   pull token for public packages only, so this distinguishes the two states
   from any machine:

   ```bash
   t=$(curl -s "https://ghcr.io/token?service=ghcr.io&scope=repository:webmaxru/qravn/resolver:pull" | jq -r .token)
   curl -s -o /dev/null -w '%{http_code}\n' -H "Authorization: Bearer $t" \
     -H 'Accept: application/vnd.oci.image.index.v1+json' \
     https://ghcr.io/v2/webmaxru/qravn/resolver/manifests/<sha>
   # 200 => public, 401 => private
   ```

   **History (26 July 2026).** A `workflow_dispatch` run built and pushed the
   image, logged in to Azure over OIDC, and deployed `resolver.bicep`, creating
   the managed environment and the Container App. The app went to `Failed` state
   for exactly one reason, named by the deployment error:

   ```
   Field 'template.containers.resolver.image' is invalid ... ghcr.io: UNAUTHORIZED: authentication required
   ```

   The package was private and no pull credential had been supplied - which is
   precisely what the `/healthz` gate exists to expose. Supplying
   `GHCR_PULL_TOKEN` and re-running was the fix.

   **Live since 27 July 2026.** `GHCR_PULL_TOKEN` and `AZURE_ACA_ENABLED=true`
   are set, and the deploy completes in about 80 seconds with all steps green,
   including the health probe. The service answers at:

   ```
   https://qravn-resolver.victoriouscoast-8a38643f.westeurope.azurecontainerapps.io
   ```

   Verified against the running service rather than the test doubles: the hop
   budget truncates a real 10-redirect chain at 6 entries with `max_hops`; the
   metadata IP, loopback, RFC1918 and `file://` are all refused with HTTP 422;
   and `localtest.me`, a public DNS name that resolves to 127.0.0.1, is refused
   too - which is the case that proves IP validation happens *after* DNS rather
   than being a literal-IP blocklist. CORS echoes the live site origin and sends
   no allow header at all for an unknown one.

   This confirms the cost design against reality rather than only on paper:
   `rg-qravn` contains the static site, the managed environment and the
   container app, **and no Log Analytics workspace and no container registry**.
   The app reports `minReplicas: 0`, `maxReplicas: 3`, matching the template.
   With zero replicas running there is no compute charge.
4. Push a change under `services/resolver/**` or `infra/**`, or run the **Deploy
   Resolver** workflow via **workflow_dispatch**. It builds the image, pushes it
   to `ghcr.io/<owner>/qravn/resolver:<sha>`, and runs
   `az deployment group create` against `resolver.bicep`.

`provision-resolver.ps1` prints the exact `gh secret set` / `gh variable set`
commands, which is useful if you ever need to recreate the identity from
scratch or point the deployment at a different subscription.

### Option B - one-off from this machine

```powershell
# Registers Microsoft.App, creates rg-qravn if needed, and deploys resolver.bicep.
# Prompts securely for the ghcr.io read:packages token.
# Preview first:
./infra/provision-resolver.ps1 -WhatIf
# Then run for real (push the image to ghcr.io first, or use Option A):
./infra/provision-resolver.ps1
```

The container image must already exist in ghcr.io for the first revision to
become healthy; if it does not, use Option A (which builds and pushes before
deploying).

### Validate the Bicep without deploying

```powershell
az bicep build --file infra/resolver.bicep --outfile infra/resolver.compiled.json
# inspect, then delete the generated file - build output is not committed:
Remove-Item infra/resolver.compiled.json
```

---

## Sources

- [Billing in Azure Container Apps](https://learn.microsoft.com/azure/container-apps/billing) - Consumption meters, "no resource consumption charges" at zero replicas, free grants.
- [Log storage and monitoring options](https://learn.microsoft.com/azure/container-apps/log-options#configure-logging-options) - `--logs-destination` accepts `none`.
- [Deploy to Azure Container Apps with GitHub Actions](https://learn.microsoft.com/azure/container-apps/github-actions#deploy-images-from-non-acr-registries) - pulling private images from ghcr.io with credentials.
- [Reducing cold-start time](https://learn.microsoft.com/azure/container-apps/cold-start) - what a cold start is and how to mitigate it.
- [Set scaling rules](https://learn.microsoft.com/azure/container-apps/scale-app) - HTTP concurrency scaling and replica limits.
- [Container Apps pricing](https://azure.microsoft.com/pricing/details/container-apps/) and [Container Registry pricing](https://azure.microsoft.com/pricing/details/container-registry/) and [Bandwidth pricing](https://azure.microsoft.com/pricing/details/bandwidth/) - list rates and free allowances.
- [Connect from Azure with OpenID Connect](https://learn.microsoft.com/azure/developer/github/connect-from-azure-openid-connect) - OIDC federated credentials for GitHub Actions.
- [Start analyzing costs](https://learn.microsoft.com/azure/cost-management-billing/costs/quick-acm-cost-analysis) - verifying spend in the portal.
- [Custom domains with Azure Static Web Apps](https://learn.microsoft.com/azure/static-web-apps/custom-domain) - free managed certificates, custom-domain options, public DNS and renewal requirements.
- [Set up a custom domain in Azure Static Web Apps](https://learn.microsoft.com/azure/static-web-apps/custom-domain-external) - external DNS CNAME setup for a subdomain.
- [Set up an apex domain in Azure Static Web Apps](https://learn.microsoft.com/azure/static-web-apps/apex-domain-external) - apex TXT validation and ALIAS/ANAME/CNAME flattening or A record options.
- [Custom domain names and free managed certificates in Azure Container Apps](https://learn.microsoft.com/azure/container-apps/custom-domains-managed-certificates) - `asuid` TXT verification, direct CNAME/A requirements, managed certificate binding, external ingress, and CAA `digicert.com` requirement.
- [Cloudflare proxy status](https://developers.cloudflare.com/dns/proxy-status/) - proxied versus DNS-only behavior and why domain ownership records should not be proxied.
- [Cloudflare SSL/TLS encryption modes](https://developers.cloudflare.com/ssl/origin-configuration/ssl-modes/) - Flexible, Full, and Full (strict) behavior.
- [Cloudflare Universal SSL](https://developers.cloudflare.com/ssl/edge-certificates/universal-ssl/) - free edge certificates and first-level subdomain coverage.
- [Cloudflare CAA records](https://developers.cloudflare.com/ssl/edge-certificates/caa-records/) - CAA record purpose, inheritance, and CNAME-chain considerations.
