const ACRONYMS: Record<string, string> = {
  id: "ID", url: "URL", uri: "URI", ip: "IP", dns: "DNS", sku: "SKU", vm: "VM", vnet: "VNet",
  api: "API", json: "JSON", dlp: "DLP", ssl: "SSL", tls: "TLS", http: "HTTP", https: "HTTPS",
  cpu: "CPU", gpu: "GPU", rbac: "RBAC", aks: "AKS", acr: "ACR", sql: "SQL", oauth: "OAuth",
};

/** "--vault-name" → "Vault name", "--applicationId" → "Application ID". */
export function friendlyLabel(flag: string): string {
  const words = flag
    .replace(/^-+/, "")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((w) => w.toLowerCase());
  return words
    .map((w, i) => ACRONYMS[w] ?? (i === 0 ? w.charAt(0).toUpperCase() + w.slice(1) : w))
    .join(" ");
}
