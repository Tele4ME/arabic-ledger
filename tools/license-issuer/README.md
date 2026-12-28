# License tool (vendor side)

Issues the signed license files the application checks. Offline, no dependencies, Node 18+. Full background: `docs/LICENSING.md`.

```bash
# once, on a trusted computer — then keep vendor-private.pem OFFLINE (USB in a safe) and BACK IT UP; losing it means re-licensing every customer
node tools/license-issuer/license-tool.mjs keygen --out ~/arabic-ledger-keys
#   → paste the printed public key into src/main/license/vendorKey.ts (VENDOR_PUBLIC_KEY), rebuild

# per customer: they send the machine code from Settings → License
node tools/license-issuer/license-tool.mjs issue --key ~/arabic-ledger-keys/vendor-private.pem \
     --machine 1A2B-3C4D-5E6F-7A8B --customer "Al Noor Trading" --features restaurant,factory --tier standard --expires 2027-12-31
#   → license-LIC-….lic : send it by e-mail/USB; the customer pastes it or chooses the file in Settings → License
#   perpetual license: --perpetual instead of --expires

node tools/license-issuer/license-tool.mjs inspect license-LIC-….lic --pub ~/arabic-ledger-keys/vendor-public.txt
```

* `dev-keys/` holds a **development** key pair so developers and tests can issue licenses. Builds that trust it show a warning to administrators and `npm run dist` refuses to package them.
* Never commit `keys/`, issued `*.lic` files or any production private key (they are in `.gitignore`).
* Features are module ids: `restaurant`, `factory` today. A license without a feature does not allow that module.
