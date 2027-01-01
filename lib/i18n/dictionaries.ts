/**
 * The site's visible text, in English and Portuguese.
 *
 * English is the default and is the source of the type: `Dictionary` is derived
 * from `en`, and `pt` must satisfy that type. Any key missing from or extra in
 * `pt` becomes a compile error, so the two languages cannot drift apart
 * silently.
 *
 * No visible text outside this file. The Portuguese copy is the product's
 * Brazilian UI and stays in Portuguese.
 */

export const en = {
  nav: {
    brand: "Niara",
    product: "Register",
    pmes: "SME Registry",
    global: "Exchange Registry",
    signing: "Document Signing",
    verify: "Verify",
    transferable: "Transferable Records",
    wallet: "Wallet",
    productsLabel: "Other Niara products",
    menu: "Menu",
    mainLabel: "Main",
    exchange: "Exchange",
    sme: "SME",
    languageLabel: "Language",
  },

  home: {
    eyebrow: "Niara Register",
    headlineLine1: "The Niara ledger.",
    headlineLine2: "Open, verifiable, immutable.",
    lede:
      "Every transaction and every document signature across Niara's products is recorded on the blockchain and mirrored here — with the hash and the link for independent verification on the block explorer.",
    ctaPmes: "View the Niara-SMEs registry",
    ctaSigning: "Verify a signature",
    cards: {
      pmes: {
        title: "SME Registry",
        text: "Actual transactions from the SME offerings, indexed directly from the contracts on Sepolia and the program on Solana Devnet.",
      },
      global: {
        title: "Exchange Registry",
        text: "Niara Exchange settlements, read directly from each network by the Register's own indexer. Testnets only, test tokens.",
      },
      signing: {
        title: "Document Signing",
        text: "SHA-256 document hashes, anchored on-chain as proof of authorship and integrity.",
      },
    },
  },

  pmes: {
    eyebrow: "SME Registry",
    title: "Niara-SMEs transactions",
    lede:
      "A mirror of the transactions executed on the Niara-SMEs contracts on the Sepolia test network and on the niara-pmes-solana program on Solana Devnet. Each entry shows its network and points to the transaction on that network's explorer.",
    numberingNote:
      "Entries are numbered in the order the Register recorded them. Events indexed retroactively keep their original on-chain date.",
    empty: "No transactions indexed yet.",
    disconnected:
      "The indexer is not connected to a Postgres database on this instance. This does not mean there are no transactions — it means the read path has not been switched on yet.",
  },

  global: {
    eyebrow: "Exchange Registry",
    title: "Niara Exchange settlements",
    lede:
      "An independent on-chain record of every Niara Exchange settlement on Solana Devnet, Base Sepolia, Robinhood Chain Testnet and Tempo Testnet, most recent first. Each row links to its transaction on the network's own explorer.",
    testnetBadge: "TESTNET — test tokens, no real value",
    source: "Read directly from each network by the Register indexer — not copied from the Exchange's database.",
    syncTitle: "Last synced",
    syncBlock: "block",
    syncSlot: "slot",
    syncNotYet: "not synced yet",
    syncCatchingUp: "catching up:",
    syncBehindBlocks: "blocks behind",
    syncBehindSlots: "slots behind",
    syncNotIndexed: "not indexed yet",
    syncAt: "at",
    filterLabel: "Network",
    filterAll: "All networks",
    walletLabel: "Wallet",
    walletPlaceholder: "0x… or Solana address",
    walletApply: "Show",
    walletClear: "Clear",
    walletShowing: "Settlements where this wallet is the buyer or the seller:",
    walletInvalid: "That is not an EVM address (0x + 40 hex) or a Solana public key. Showing every settlement.",
    walletEmpty: "No settlements indexed for this wallet.",
    colSide: "Side",
    bought: "Bought",
    sold: "Sold",
    colNetwork: "Network",
    colTime: "Time (UTC)",
    colAsset: "Asset",
    colLots: "Lots",
    colPrice: "Price",
    colNotional: "Notional",
    colFee: "Fee",
    colCashback: "Cashback",
    colBuyer: "Buyer",
    colSeller: "Seller",
    colExplorer: "Explorer",
    explorer: "Explorer",
    details: "Details",
    unitsNote:
      "One lot is one whole token of the asset: the lot size is an Exchange market parameter and is not recorded on-chain. Price is per lot. Price, notional, fee and cashback are in the payment token named on each row. Notional is what the buyer paid, fee included; the seller received notional minus fee; cashback is the part of the fee credited to the asset's issuer.",
    empty: "No settlements indexed yet.",
    notConnected:
      "The Register API is not connected on this instance. This does not mean there are no settlements — it means the read path has not been switched on here.",
    unreachable: "The Register API could not be reached right now. Try again in a moment.",
    loadMore: "Load more",
    loading: "Loading…",
    loadError: "Could not load more settlements. Try again.",
    // Deep link /global-registry/{network}/{tx}
    txEyebrow: "Exchange Registry · settlement",
    txTitle: "Settlement on",
    txNotIndexedTitle: "Not indexed yet",
    txNotIndexedText:
      "The Register indexer has not recorded this transaction. It reads finalized data only, so a new settlement appears a few minutes after it lands on the network; a transaction that is not a Niara Exchange settlement never appears here. You can check the transaction on the network's explorer:",
    txUnreachable:
      "The Register API could not be reached, so this page cannot say whether the transaction is indexed. You can check it on the network's explorer:",
    txOpenExplorer: "Open in the explorer",
    txBack: "All settlements",
    fieldNetwork: "Network",
    fieldTx: "Transaction",
    fieldMatch: "Match id",
    fieldBlock: "Block",
    fieldSlot: "Slot",
    fieldTime: "Time (UTC)",
    fieldContract: "Settlement contract / program",
    fieldAsset: "Asset",
    fieldPaymentToken: "Payment token",
    fieldBaseQuantity: "Quantity (base units)",
    fieldLots: "Lots",
    fieldPrice: "Price per lot",
    fieldNotional: "Notional (paid by the buyer)",
    fieldFee: "Fee",
    fieldCashback: "Cashback to the issuer",
    fieldSellerReceives: "Seller received",
    fieldBuyer: "Buyer",
    fieldSeller: "Seller",
    noSymbol: "no symbol",
  },

  wallet: {
    // What a Niara Wallet record shows (lib/wallet-ledger.ts). {agent}, {wallet}: short address or @payment key.
    categories: { statement: "Statement", charges: "Charges", agent: "Agent", account: "Account" },
    kinds: {
      wallet_created: "Wallet created",
      transfer: "Transfer",
      agent_payment: "Agent payment",
      charge_created: "Charge created",
      charge_paid: "Charge paid",
      charge_revoked: "Charge revoked",
      agent_added: "Agent added",
      agent_limits_changed: "Agent limits changed",
      agent_renewed: "Agent renewed",
      agent_revoked: "Agent revoked",
      passkey_added: "Device (passkey) added",
      passkey_removed: "Device (passkey) removed",
      policy_changed: "Approval policy and daily limits changed",
      alias_registered: "Payment key registered",
      alias_released: "Payment key released",
      charge_session_opened: "Charges session opened",
      charge_session_closed: "Charges session closed",
      delegation_approved: "Token delegation approved",
      delegation_revoked: "Token delegation revoked",
      delegation_expired: "Token delegation ended",
      token_approval: "Token approval (earlier program version)",
      program_config: "Program configuration",
      unknown_instruction: "Instruction not decoded",
    } as Record<string, string>,
    kindProposal: {
      transfer: "Payment approved at an agent's request",
      agent_limits_changed: "Agent limits changed at the agent's request",
      agent_renewed: "Agent renewed at the agent's request",
    } as Record<string, string>,
    agentOf: "Agent of {wallet}",
    agentFor: "Agent {agent} for {wallet}",
    baseUnits: "base units",
    // The Wallet pages (/wallet and /wallet/{network}/{signature}).
    eyebrow: "Wallet",
    title: "Niara Wallet records",
    lede:
      "Every successful on-chain transaction of the Niara Wallet (wallet as a service): money in and out, charges, what agents did and how wallets are set up. Most recent first; each record links to its transaction on the network's explorer.",
    source: "Read directly from the chain by the Register indexer: nothing comes from the Wallet's servers.",
    privacy: "Only on-chain data is shown. Contacts (end-to-end encrypted), KYC, e-mail and device names are not on-chain and never appear here.",
    testnetBadge: "TESTNET — test tokens, no real value",
    testnet: "TESTNET",
    filterCategory: "Category",
    filterAll: "All",
    filterAsset: "Asset",
    assetAll: "All assets",
    filterFrom: "From",
    filterTo: "To",
    filterWallet: "Address",
    walletPlaceholder: "Wallet, payer, recipient or agent",
    apply: "Apply",
    clear: "Clear filters",
    ignored: "A filter value was not valid and was ignored:",
    datesNote: "Dates are São Paulo days (BRT).",
    datePlaceholder: "YYYY-MM-DD",
    empty: "No Wallet records match.",
    notConnected: "The Register database is not connected on this instance. This does not mean there are no records.",
    notMigrated: "The Wallet ledger is not available yet on this instance (its database table has not been created).",
    unreachable: "The Register database could not be reached right now. Try again in a moment.",
    older: "Older records",
    newest: "Back to the newest",
    sidePaying: "Paying side",
    sideReceiving: "Receiving side",
    sideWallet: "Wallet",
    from: "From",
    to: "To",
    orbLabel: "Nia-Orb: an AI agent acted",
    orbNote: "The Nia-Orb marks every record an AI agent initiated or that configured an agent, on both sides.",
    unitsNote:
      "Amounts are in the asset's own units, with the symbol stored in the token's on-chain metadata. A token without metadata shows its short address; an amount whose decimals are unknown shows base units.",
    txEyebrow: "Wallet · transaction",
    txTitle: "Wallet transaction",
    txBack: "All Wallet records",
    txOpenExplorer: "Open in the explorer",
    txNotIndexedTitle: "Not indexed yet",
    txNotIndexedText:
      "The Register has no Wallet record for this transaction. It reads finalized data only, so a new transaction appears a few minutes after it lands; a failed transaction, or one that is not a Niara Wallet transaction, never appears.",
    txInstructions: "Instructions of this transaction",
    fieldNetwork: "Network",
    fieldSignature: "Signature",
    fieldSlot: "Slot",
    fieldTime: "Time",
    fieldInstruction: "Instruction",
    fieldPosition: "Position",
    fieldCategories: "Categories",
    fieldAgent: "Agent",
    fieldReference: "Reference",
    fieldProgram: "Program",
    fieldDetails: "On-chain details",
    positionTop: "instruction {ix}",
    positionInner: "instruction {ix}, call {inner} (from another program)",
  },

  signing: {
    eyebrow: "Document Signing",
    title: "Prove that a document is authentic",
    lede:
      "Sign a PDF with your ICP-Brasil or EU (eIDAS) certificate (PAdES) or register any file, and record its fingerprint on-chain. You receive a non-transferable receipt in your wallet and a proof package with a W3C verifiable credential. The document never leaves your browser.",
    contractPrefix: "The signature registry contract (",
    contractSuffix:
      ") is the same contract on Ethereum Sepolia, Base Sepolia, Robinhood Chain Testnet, HyperEVM Testnet and Tempo Testnet. The hash is computed in your browser and each signature becomes a real transaction, verifiable on the network's explorer: ",
    historyTitle: "Documents already recorded",
    historyLede:
      "A mirror of every document recorded on Ethereum Sepolia, Base Sepolia, Robinhood Chain Testnet, HyperEVM Testnet, Tempo Testnet and Solana Devnet, most recent first. Each entry links to its transaction on the network's own block explorer — except HyperEVM Testnet, which has no working public explorer: there the link opens a page that reads the transaction live from the network's official RPC.",
    hyperEvmReader: "HyperEVM (read from RPC)",
    solanaPrefix: "The Solana program (",
    solanaSuffix:
      ") follows the same rules on Solana devnet: commit-reveal, one immutable record per document and wallet, with rent paid by the signer's own wallet — Niara never holds the document or the keys.",
    empty: "No documents recorded yet.",
    historyV2Title: "Registered documents",
    historyV2Lede:
      "Records from the current registry: only the fingerprint, the hash scheme and the receipt are public. Names and types stay with each holder.",
    privateDocument: "Private document",
    privateName: "name private",
    receiptLabel: "receipt",
    verifyLabel: "verify",
    legacyHistoryTitle: "Previous version (name and type public)",
    disconnected:
      "The indexer is not connected to a Postgres database on this instance. This does not mean there are no documents — it means the read path has not been switched on yet.",
  },

  register: {
    networkTitle: "Network",
    modeTitle: "Document",
    modeSign: "Sign a PDF with a digital certificate (ICP-Brasil or EU)",
    modeSignHint: "PAdES signature made in your browser with your certificate file, token or smart card",
    modeSigned: "PDF already signed",
    modeSignedHint: "A PDF that already carries PAdES signatures",
    modeOther: "Any other file",
    modeOtherHint: "Recorded with a private salt; no digital signature inside",
    choosePdf: "Choose the PDF",
    chooseFile: "Choose the file",
    computing: "Reading the file in your browser...",
    file: "File:",
    privacyNote:
      "Nothing is uploaded: the file stays in your browser. On-chain only the fingerprint goes, plus a commitment to the name and type that cannot be read without your salt.",
    alreadyHint: "Registered this file before? Its proof package is the only way to find that record.",
    alreadyHintLink: "check it on Verify",
    lookupRunning: "Checking the six networks for this file...",
    lookupFound: "This file is already recorded on-chain:",
    lookupV1: "previous version (name and type public)",
    lookupV2: "signed PDF",
    lookupNotCounted: "not counted (old v2 registry after its retirement)",
    lookupNone: "This file is not recorded on any of the six networks.",
    lookupNoneSalted:
      "Not found on the six networks as a signed PDF or an old record. Salted records cannot be found from the file alone (that is what keeps them private): only their proof package finds them.",
    lookupFailed: "Could not check:",
    seenHere: "This file was already registered from this browser:",
    seenHereSalted:
      "Registering it again creates a new, independent record with a new salt. The first record is still the proof that counts.",
    metaTitle: "Document",
    metaHint:
      "The name stays private: only a salted commitment to it goes on-chain, and it goes into your proof package so you can prove it later. The type is public and appears in the registry.",
    nameField: "Document name (private)",
    typeField: "Document type (public)",
    namePlaceholder: 'e.g. "Shareholders meeting minutes — 09/10/2026"',
    typePlaceholder: "Choose the type",
    nameTypeRequired: "Fill in the name and choose the type to register.",
    recordHashTitle: "Record hash (what goes on-chain)",
    schemeSigned: "SHA-256 of the signed PDF. Its signature makes it impossible to guess from a template.",
    schemeSalted: "SHA-256 of salt + file hash. Without your salt nobody can link it to the file.",
    connect: "Connect wallet",
    connecting: "Connecting...",
    checking: "Checking the network...",
    register: "Register and receive the receipt",
    waiting: "Confirm in your wallet and wait for the transaction...",
    phaseCommit: "Step 1 of 2: confirm the commitment in your wallet (it says nothing about the document)...",
    phaseWait: "Waiting for the next block before revealing...",
    phaseReveal: "Step 2 of 2: confirm the registration in your wallet...",
    commitRevealNote:
      "Registration takes two wallet confirmations: a commitment first, then the registration in a later block. This stops anyone who sees your pending transaction from registering the document before you.",
    commitExpired: "The commitment expired (it is valid for 24 hours). Register again to make a new one.",
    alreadyRecordedByYou: "This wallet already registered this document:",
    alsoRegisteredBy:
      "Other wallets also registered this document. That does not block you: your registration will be a separate record of your own. Registered by:",
    commitNotFound: "The commitment transaction went through but the network does not show it yet. Try again in a few seconds.",
    revealTimeout: "The network did not move past the commitment in time. Click register again: the commitment is reused.",
    connectedWallet: "Connected wallet:",
    chooseWallet: "Choose a wallet",
    chooseWalletHintEvm:
      "Choose the EVM wallet with the account and the test funds you want to use. Nothing connects until you pick one.",
    chooseWalletHintSolana:
      "Choose the Solana wallet with the account you want to use. Nothing connects until you pick one.",
    lastUsed: "last used",
    blockedWallets: "Not supported on Niara (not on the list of reviewed wallets):",
    notInstalled: "Not installed",
    noWalletFound: "No compatible wallet was found in this browser. Install one of these, then reload the page:",
    unlistedWallet: "{name} is not on the list of wallets Niara accepts. The connection was closed; choose a listed wallet.",
    walletConnect: "WalletConnect (phone, tablet or QR code)",
    walletConnectHint:
      "Connect a wallet app on your phone or tablet, or scan the QR code with it from a computer. Only wallets on the Niara list are accepted.",
    openInApp: "On a phone or tablet",
    openInAppHint:
      "Open this page inside your wallet app (its built-in browser connects like an extension). You will choose the file again there.",
    changeWallet: "change wallet",
    cancel: "Cancel",
    alreadyRecorded: "This record already exists on this network.",
    alreadyRecordedV1: "This file was recorded with the previous version of the Register (name and type public).",
    notDeployed:
      "The new registry is not deployed on this network yet. Choose another network or wait for the deploy.",
    noReceiptConfig: "Receipts are not configured on Solana yet.",
    noWallet: "No EVM wallet detected. Install MetaMask (or a compatible wallet).",
    wrongNetwork:
      "Your wallet stayed on {chain} and did not switch to {expected}. Switch it to {expected} in the wallet (or choose {chain} above) and try again. If more than one wallet is installed, check which one answered.",
    contractNotOnWallet:
      "Your wallet's connection does not see the registry on this network. Check the network's RPC in the wallet and try again.",
    noSolanaWallet: "No Solana wallet detected. Install Phantom (or Solflare).",
    walletEvm: "MetaMask or compatible",
    walletSolana: "Phantom or Solflare",
    rejected: "The request was rejected in the wallet.",
    error: "Could not register the document.",
    success: "Registered. The receipt is in your wallet.",
    receiptEvm: "Soulbound receipt (ERC-721 + ERC-5192), token id",
    receiptSolana: "Soulbound receipt (compressed NFT, frozen collection), asset id",
    receiptWalletNote:
      "It shows in wallets that list NFTs (on Solana, only with an RPC that supports the DAS API). It cannot be transferred, not even by you.",
    receiptWalletNoteEvm:
      "It is already in your wallet (on-chain). MetaMask does not list NFTs on testnets by itself: use the button below to show it there. It cannot be transferred, not even by you.",
    addToWallet: "Show the receipt in my wallet",
    addToWalletDone: "Added to your wallet",
    addToWalletManual: "Your wallet did not accept the request. Add it by hand (NFTs → Import NFT):",
    viewTx: "view transaction",
    verifyLink: "open the verification page",
    networks: {
      sepolia: "Ethereum Sepolia",
      "base-sepolia": "Base Sepolia",
      "robinhood-testnet": "Robinhood Chain Testnet",
      "hyperevm-testnet": "HyperEVM Testnet",
      "tempo-testnet": "Tempo Testnet",
      "solana-devnet": "Solana Devnet",
    },
  },

  pades: {
    frameworkTitle: "Country / legal framework of your certificate",
    frameworkPlaceholder: "Select the certificate's country / framework…",
    frameworkRequired: "Choose the country / framework of your digital certificate to continue.",
    frameworkBr: "Brazil — ICP-Brasil",
    frameworkEu: "European Union — eIDAS",
    sourceFileEu: "Certificate file (.pfx / .p12)",
    sourceDeviceEu: "Smart card, token, eID card or installed certificate",
    euLevelNote:
      "A qualified electronic signature (QES) needs the key on a qualified device: smart card, token or national eID card. With a certificate file the result is at most an advanced signature with a qualified certificate.",
    policyNoteEu:
      "PAdES baseline B-B (ETSI EN 319 142-1), no timestamp. Check it on the European Commission's DSS validator.",
    sourceTitle: "Certificate",
    sourceA1: "A1 file (.pfx / .p12)",
    sourceA3: "A3 token or installed certificate",
    sourceA3Hint: "Uses the Web PKI component (free on localhost; production needs a Lacuna license).",
    pfxFile: "Certificate file",
    password: "Password",
    open: "Open certificate",
    opening: "Opening...",
    wrongPassword: "Wrong password, or the file is damaged or not a certificate.",
    missingMac:
      "This file has no integrity check (MAC), so changes to it can't be detected. Export the certificate again with a password.",
    listA3: "List certificates",
    listing: "Looking for certificates...",
    webPkiMissing: "The Web PKI component is not installed.",
    installWebPki: "Install Web PKI",
    noCertificates: "No certificate found.",
    icpBadge: "ICP-Brasil",
    signerLabel: "Signer:",
    validUntil: "valid until",
    reason: "Reason (optional, goes inside the signature)",
    sign: "Sign PDF",
    signing: "Signing in your browser...",
    signed: "PDF signed. Download it: the file you keep is the one registered.",
    download: "Download signed PDF",
    signError: "Could not sign the PDF.",
    keyNote:
      "Your private key never leaves your computer: the A1 file is opened only in this tab and the A3 key stays in the token.",
    policyNote:
      "Policy ICP-Brasil PA_PAdES_AD_RB_v1_3 (no timestamp). Adobe Acrobat lists this signature type as unknown; check it on the ITI verifier.",
    reportTitle: "Signatures in this PDF",
    noSignatures: "This PDF has no digital signatures.",
    valid: "valid",
    invalid: "INVALID",
    modified: "file changed after this signature",
    coversAll: "covers the whole file",
    chainIcp: "chains to",
    chainIncomplete: "chain not included in the file",
    chainUntrusted: "does not chain to ICP-Brasil or to the EU trusted lists",
    chainEu: "EU trusted list",
    levelQes: "qualified electronic signature (QES)",
    levelAdesqc: "advanced signature with a qualified certificate",
    levelNotQualified: "certificate not declared qualified for this use",
    seal: "electronic seal",
    policy: "policy",
    noPolicy: "no ICP-Brasil policy declared",
    padesBaseline: "PAdES baseline (ETSI)",
    revocationNote:
      "Revocation (CRL/OCSP) is not checked here. For the official validation use the ITI verifier:",
    itiLink: "validar.iti.gov.br",
    revocationNoteEu:
      "EU result: from the EU trusted lists ({list}), without the status history, the list qualifiers, revocation or timestamps. The reference is the European Commission's validator:",
    dssLink: "EU DSS validator",
  },

  proof: {
    title: "Proof package",
    lede:
      "Niara keeps no copy of your document, salt or name. Everything needed to prove this record later goes into this package, saved automatically when the record is made. Optionally, add your wallet's signature to it (a holder presentation); the package is saved again.",
    saltWarning:
      "Without this package a salted record cannot be re-verified: the salt exists only here.",
    issue: "Get verifiable credential (W3C VC 2.0)",
    issuing: "Issuing...",
    issued: "Credential issued by Niara (did:web), signed with JOSE.",
    issuerDown: "The credential issuer is not configured on this instance.",
    issueError: "Could not issue the credential.",
    present: "Add your wallet's signature (optional)",
    presenting: "Waiting for the wallet signature...",
    presented: "Presentation signed by your wallet.",
    presentEvmNote:
      "On EVM the presentation is signed with EIP-712 (EthereumEip712Signature2021, a W3C CCG draft, not a W3C Recommendation).",
    download: "Download proof package (.json)",
    downloadAgain: "Download the proof package again",
    autoSaved:
      "Proof package saved to your downloads ({file}). Keep it with the file: it is the only way to prove this record later.",
    downloadPdf: "Download signed PDF again",
  },

  verify: {
    eyebrow: "Verification",
    title: "Verify a record",
    lede:
      "Check a document against what is on-chain. Everything runs in your browser: the file and the proof package are not uploaded.",
    hashField: "Record hash",
    networkField: "Network",
    go: "Look up",
    invalidHash: "Enter a 64-hex-digit hash.",
    recordTitle: "On-chain record",
    notFound: "No record with this hash on this network.",
    notDeployed: "The new registry is not deployed on this network yet.",
    rpcDown: "Could not read the network right now. Try again in a moment.",
    signer: "Signer",
    registeredAt: "Registered at",
    scheme: "Hash scheme",
    schemeSigned: "SHA-256 of a signed PDF",
    schemeSalted: "Salted SHA-256",
    documentType: "Document type",
    metadata: "Document name",
    metadataNone: "none committed",
    metadataPrivate: "private: drop the proof package below to see and check the name and file name",
    registration: "Registration",
    registrationV3: "commit-reveal (v3): the signer committed before revealing, so the record could not be taken from the mempool",
    registrationV2: "single transaction (v2, before commit-reveal)",
    orb: "ORB analysis",
    orbYes: "yes, attested by the ORB key · report hash",
    orbNo: "no",
    recordsTitle: "{n} records of this document",
    recordsNote:
      "Each wallet that registers a document gets its own record. The list shows who registered it and when; who signed a PAdES PDF is inside the PDF.",
    recordN: "Record {i}",
    useForCheck: "Check the proof package against this record",
    checkingAgainst: "The proof check below uses this record.",
    retiredV2Title: "Not counted",
    retiredV2:
      "Made on the old v2 registry after Niara replaced it on this network. v2 cannot be paused and had no commit-reveal, so this record did not come from Niara Register and may be a copy taken from the mempool.",
    receipt: "Receipt",
    legacyTitle: "Record from the previous version",
    legacyNote: "Recorded before v2: name and type are public on-chain.",
    dropTitle: "Check your files",
    dropLede: "Drop the document and/or the proof package (.json). Nothing leaves your browser.",
    chooseFiles: "Choose files",
    fileMatches: "The document matches this record.",
    fileDoesNotMatch: "The document does NOT match this record.",
    needSalt: "This record is salted: add the proof package to check the document.",
    metaMatches: "Name and type match the on-chain commitment:",
    fileNameChecked: "File checked:",
    fileNameDeclared: "File name stated in the proof package (not on-chain, for privacy):",
    metaDoesNotMatch: "Name and type in the package do NOT match the on-chain commitment.",
    vcValid: "Credential signature valid, issued by",
    vcInvalid: "Credential signature INVALID:",
    vcMismatch: "The credential is about another record.",
    vpValid: "Presentation signed by the holder wallet",
    vpInvalid: "Presentation signature INVALID:",
    x5c: "The issuer attached a certificate chain (x5c).",
    issueFromPackage: "Get the verifiable credential for this package",
    issuingFromPackage: "Issuing...",
    issuedFromPackage: "Credential issued. Download the updated package and keep it instead of the old one.",
    downloadUpdated: "Download updated proof package (.json)",
  },

  etr: {
    eyebrow: "Transferable records",
    title: "Electronic transferable records",
    lede:
      "Promissory notes, bills of lading, warehouse receipts: documents whose holder has rights. The record exists once, is controlled by one wallet at a time, and passes from hand to hand on-chain.",
    mletrNote:
      "Designed to line up with the UNCITRAL Model Law on Electronic Transferable Records (MLETR): singularity, exclusive control, integrity, amendment, surrender and termination. MLETR only has legal effect where a country has enacted it, and Brazil has not: this is not a claim of legal compliance.",
    issueTitle: "Issue a record",
    documentFile: "Document (ideally the signed PDF)",
    holder: "First holder (wallet address)",
    issue: "Issue",
    lookupTitle: "Open a record",
    originalHash: "Hash of the original document",
    open: "Open",
    notFound: "No transferable record with this hash on this network.",
    notDeployed: "Transferable records are not deployed on this network yet.",
    issuer: "Issuer",
    controller: "Person in control",
    version: "Version",
    status: "Status",
    statuses: { active: "active", surrendered: "surrendered", terminated: "terminated" },
    currentHash: "Current document hash",
    pending: "Pending amendment",
    actionsTitle: "What your wallet can do",
    noActions: "Connect the wallet that is the issuer or the person in control.",
    transferTo: "Transfer control to",
    transfer: "Transfer control",
    amendFile: "New version of the document",
    propose: "Propose amendment",
    cancel: "Cancel proposal",
    accept: "Accept amendment",
    surrender: "Surrender to the issuer",
    terminate: "Terminate",
    reasons: { 0: "fulfilled", 1: "replaced by paper", 2: "other" },
    done: "Done.",
    connectFirst: "Connect wallet",
  },

  /**
   * Sentence for each event, built from the `dados` column. The {key}
   * placeholders are replaced at display time: addresses become a truncated
   * link to the explorer, the rest goes in as text.
   */
  phrases: {
    offering_created:
      "Offering {offering} created directly by issuer {issuer} — target {minTarget} to {maxTarget} {currency}, {pricePerShare} {currency} per share, closes {deadline}",
    investment:
      "Investor {investor} invested {amount} {currency} in offering {offering}",
    offering_closed:
      "Offering {offering} {outcome} — {totalRaised} {currency} raised",
    offering_cancelled: "Offering {offering} was cancelled",
    shares_redeemed:
      "Investor {investor} redeemed {shares} shares in offering {offering}",
    funds_released:
      "{issuerAmount} {currency} released to issuer {issuer}, {fee} {currency} protocol fee ({protocol}), in offering {offering}",
    refund:
      "Investor {investor} refunded {amount} {currency} in offering {offering}",
  },

  // A whole verb phrase, not an adjective: the two languages phrase the
  // closing too differently for a single template.
  outcomes: {
    success: "closed successfully",
    failure: "closed without reaching its target",
    unknown: "closed with an undetermined outcome",
  },

  entry: {
    numberPrefix: "no.",
    confirmed: "confirmed on-chain",
    awaitingConfirmation: "awaiting confirmation",
    // the signature status is another database field ("assinado_onchain" |
    // "pendente"), with its own glossary terms
    signedOnchain: "Signed on-chain",
    // the key mirrors the database value "pendente"; the label is the chosen text
    pending: "Awaiting confirmation",
    viewOnSepolia: "view on Sepolia",
    viewOnSolana: "view on Solana Explorer",
    viewOnBase: "view on BaseScan",
    viewOnRobinhood: "view on Robinhood Explorer",
    viewOnHyperEvm: "verify on-chain",
    networkHyperEvm: "HyperEVM Testnet",
    viewOnTempo: "view on Tempo Explorer",
    networkTempo: "Tempo Testnet",
    networkSepolia: "Ethereum Sepolia",
    networkSolana: "Solana Devnet",
    networkBase: "Base Sepolia",
    networkRobinhood: "Robinhood Chain Testnet",
    hash: "hash",
    signer: "signer",
  },

  /**
   * Label per event type. The indexer stores `tipo_evento` and `descricao` in
   * Portuguese in Postgres (existing data), so the label comes from here, keyed
   * by `tipo_evento`, and `descricao` only shows as a fallback.
   */
  events: {
    "Oferta criada": "Offering created",
    Aporte: "Investment",
    "Oferta encerrada": "Offering closed",
    "Oferta cancelada": "Offering cancelled",
    "Resgate de cotas": "Shares redeemed",
    "Recursos liberados": "Funds released",
    Reembolso: "Refund",
    "Documento assinado": "Document signed",
  },

  loading: "Loading...",

  /**
   * Label per document type, for display ONLY. The field is free text in the
   * form, so this map covers the values in use; any new value shows as it was
   * typed. What is recorded on-chain never changes.
   */
  documentTypes: {
    NDA: "NDA",
    "Contrato de Locação": "Lease Agreement",
    Ata: "Minutes",
  },

  /**
   * Display label of the currency, by the symbol() the indexer stores in
   * `dados`. The test token is called "mBRL" on-chain; on screen it shows as
   * "MockBRL", so there is no doubt it is not real. A symbol outside the map
   * shows as it came.
   */
  currencies: {
    mBRL: "MockBRL",
  },

  explorer: {
    eyebrowTx: "Transaction",
    eyebrowAddress: "Address",
    sourcePrefix: "Read live from the official RPC of ",
    sourceSuffix:
      " when this page loaded — not from Niara's database. Anyone can repeat the same query (see below).",
    status: "Status",
    success: "Success",
    reverted: "Reverted — nothing was recorded",
    pending: "Pending — not yet included in a block",
    block: "Block",
    confirmations: "confirmations",
    blockTime: "Block time",
    from: "From (signer)",
    to: "To",
    niaraContract: "Niara Register contract",
    createdContract: "Contract created",
    gasUsed: "Gas used",
    recordTitle: "Document recorded — DocumentoRegistrado event",
    document: "Document",
    type: "Type",
    documentHash: "SHA-256 hash",
    signer: "Signer",
    recordedAt: "Recorded at",
    checkTitle: "Checked now on the contract — verificar(hash)",
    matches:
      "The contract confirms this record: same hash, signer and timestamp. It cannot be changed or overwritten.",
    mismatch:
      "The contract currently returns different data for this hash than the event above.",
    checkFailed:
      "The RPC did not answer the verificar(hash) call just now. The event above is still on-chain; reload to try again.",
    noRecord:
      "This transaction did not emit a DocumentoRegistrado event from the Niara Register contract.",
    deployText:
      "Deployment of the Niara Register contract (RegistroAssinaturas) on this network.",
    notFoundTitle: "Transaction not found",
    notFoundText:
      "The network's RPC does not know this transaction hash. Check the hash and the network.",
    rpcTitle: "The network did not answer",
    rpcText:
      "The official RPC is unavailable or rate-limited right now. Nothing is wrong with the record — reload in a few seconds.",
    accountType: "Type",
    contractAccount: "Contract",
    plainAccount: "Account (no code)",
    codeSize: "Bytecode size",
    bytes: "bytes",
    nonce: "Transactions sent (nonce)",
    deployTx: "Deployment transaction",
    recordsTitle: "Documents recorded on this network",
    recordsLede:
      "From the Niara Register indexer (mirror of the contract's events). Each one opens the transaction read live from the RPC.",
    checkYourselfTitle: "Check it yourself",
    checkYourselfText: "The same data, straight from the network, with no Niara code in between:",
    back: "Back to Document Signing",
  },

  notFound: {
    title: "Page not found",
    text: "The address you tried does not exist in the Niara Register.",
    back: "Back to home",
  },

  error: {
    title: "Something went wrong",
    text:
      "We could not load this page. The record itself is on-chain and unaffected — only this view failed.",
    retry: "Try again",
  },

  meta: {
    title: "Niara Register",
    description:
      "Niara's ledger of transactions and signatures — on-chain proofs, queryable and verifiable.",
  },
};

/**
 * The type comes from English, the default. No `as const` on purpose: with it
 * the values would become literal types and Portuguese would never satisfy the
 * type.
 */
export type Dictionary = typeof en;

/**
 * `tipo_evento` comes from the database as a free string, so the lookup needs
 * dynamic access. It is isolated here so the dictionary keeps strictly typed
 * keys: if a language forgets an event, the build complains.
 */
export function eventLabel(dict: Dictionary, eventType: string): string | undefined {
  return (dict.events as Record<string, string>)[eventType];
}

/**
 * Display label of the document type. The value comes from a free input and
 * some records were stored with extra spaces, so the lookup uses the trimmed
 * value. With no match, it returns the trimmed value itself: information the
 * user recorded never disappears.
 */
export function documentTypeLabel(dict: Dictionary, documentType: string): string {
  const key = documentType.trim();
  return (dict.documentTypes as Record<string, string>)[key] ?? key;
}

/** Display label of the currency; with no match, the symbol itself. */
export function currencyLabel(dict: Dictionary, symbol: string): string {
  return (dict.currencies as Record<string, string>)[symbol] ?? symbol;
}

export const pt: Dictionary = {
  nav: {
    brand: "Niara",
    product: "Register",
    pmes: "Registro PMEs",
    global: "Registro da Exchange",
    signing: "Assinatura",
    verify: "Verificar",
    transferable: "Registros Transferíveis",
    wallet: "Wallet",
    productsLabel: "Outros produtos Niara",
    menu: "Menu",
    mainLabel: "Principal",
    exchange: "Exchange",
    sme: "PMEs",
    languageLabel: "Idioma",
  },

  home: {
    eyebrow: "Niara Register",
    headlineLine1: "O livro de registros da Niara.",
    headlineLine2: "Aberto, verificável, imutável.",
    lede:
      "Cada transação e cada assinatura de documento dos produtos Niara fica registrada na blockchain e espelhada aqui — com o hash e o link para conferência independente no explorador da rede.",
    ctaPmes: "Consultar registro do Niara-PMEs",
    ctaSigning: "Verificar uma assinatura",
    cards: {
      pmes: {
        title: "Registro PMEs",
        text: "Transações reais da captação de PMEs, indexadas diretamente dos contratos na Sepolia e do programa na Solana Devnet.",
      },
      global: {
        title: "Registro da Exchange",
        text: "Liquidações da Niara Exchange, lidas diretamente de cada rede pelo indexador do próprio Register. Apenas redes de teste, tokens de teste.",
      },
      signing: {
        title: "Assinatura de documentos",
        text: "Hash SHA-256 de documentos, ancorado on-chain como prova de autoria e integridade.",
      },
    },
  },

  pmes: {
    eyebrow: "Registro PMEs",
    title: "Transações do Niara-PMEs",
    lede:
      "Espelho das transações reais executadas nos contratos do Niara-PMEs na rede de testes Sepolia e no programa niara-pmes-solana na Solana Devnet. Cada linha mostra a rede e aponta para a transação no explorador dela.",
    numberingNote:
      "A numeração segue a ordem em que o Register registrou cada evento. Eventos indexados retroativamente mantêm a data original on-chain.",
    empty: "Nenhuma transação indexada ainda.",
    disconnected:
      "O indexador ainda não está conectado a um Postgres nesta instância. Isto não significa ausência de transações — significa que a leitura ainda não foi ligada.",
  },

  global: {
    eyebrow: "Registro da Exchange",
    title: "Liquidações da Niara Exchange",
    lede:
      "Um registro on-chain independente de cada liquidação da Niara Exchange na Solana Devnet, Base Sepolia, Robinhood Chain Testnet e Tempo Testnet, da mais recente para a mais antiga. Cada linha aponta para a transação no explorador da própria rede.",
    testnetBadge: "TESTNET — tokens de teste, sem valor real",
    source: "Lido diretamente de cada rede pelo indexador do Register — não copiado do banco de dados da Exchange.",
    syncTitle: "Última sincronização",
    syncBlock: "bloco",
    syncSlot: "slot",
    syncNotYet: "ainda não sincronizada",
    syncCatchingUp: "recuperando:",
    syncBehindBlocks: "blocos atrás",
    syncBehindSlots: "slots atrás",
    syncNotIndexed: "ainda não indexada",
    syncAt: "em",
    filterLabel: "Rede",
    filterAll: "Todas as redes",
    walletLabel: "Carteira",
    walletPlaceholder: "0x… ou endereço Solana",
    walletApply: "Mostrar",
    walletClear: "Limpar",
    walletShowing: "Liquidações em que esta carteira é a compradora ou a vendedora:",
    walletInvalid: "Isso não é um endereço EVM (0x + 40 hex) nem uma chave pública Solana. Mostrando todas as liquidações.",
    walletEmpty: "Nenhuma liquidação indexada para esta carteira.",
    colSide: "Lado",
    bought: "Comprou",
    sold: "Vendeu",
    colNetwork: "Rede",
    colTime: "Horário (UTC)",
    colAsset: "Ativo",
    colLots: "Lotes",
    colPrice: "Preço",
    colNotional: "Valor",
    colFee: "Taxa",
    colCashback: "Cashback",
    colBuyer: "Comprador",
    colSeller: "Vendedor",
    colExplorer: "Explorador",
    explorer: "Explorador",
    details: "Detalhes",
    unitsNote:
      "Um lote é um token inteiro do ativo: o tamanho do lote é um parâmetro de mercado da Exchange e não fica registrado on-chain. O preço é por lote. Preço, valor, taxa e cashback estão no token de pagamento indicado em cada linha. O valor é o que o comprador pagou, taxa incluída; o vendedor recebeu o valor menos a taxa; o cashback é a parte da taxa creditada ao emissor do ativo.",
    empty: "Nenhuma liquidação indexada ainda.",
    notConnected:
      "A API do Register não está conectada nesta instância. Isto não significa ausência de liquidações — significa que a leitura ainda não foi ligada aqui.",
    unreachable: "Não foi possível acessar a API do Register agora. Tente novamente em instantes.",
    loadMore: "Carregar mais",
    loading: "Carregando…",
    loadError: "Não foi possível carregar mais liquidações. Tente novamente.",
    txEyebrow: "Registro da Exchange · liquidação",
    txTitle: "Liquidação na",
    txNotIndexedTitle: "Ainda não indexada",
    txNotIndexedText:
      "O indexador do Register ainda não registrou esta transação. Ele lê apenas dados finalizados, então uma liquidação nova aparece alguns minutos depois de entrar na rede; uma transação que não é uma liquidação da Niara Exchange nunca aparece aqui. Você pode conferir a transação no explorador da rede:",
    txUnreachable:
      "Não foi possível acessar a API do Register, então esta página não consegue dizer se a transação está indexada. Você pode conferi-la no explorador da rede:",
    txOpenExplorer: "Abrir no explorador",
    txBack: "Todas as liquidações",
    fieldNetwork: "Rede",
    fieldTx: "Transação",
    fieldMatch: "Id do match",
    fieldBlock: "Bloco",
    fieldSlot: "Slot",
    fieldTime: "Horário (UTC)",
    fieldContract: "Contrato / programa de liquidação",
    fieldAsset: "Ativo",
    fieldPaymentToken: "Token de pagamento",
    fieldBaseQuantity: "Quantidade (unidades base)",
    fieldLots: "Lotes",
    fieldPrice: "Preço por lote",
    fieldNotional: "Valor (pago pelo comprador)",
    fieldFee: "Taxa",
    fieldCashback: "Cashback ao emissor",
    fieldSellerReceives: "Vendedor recebeu",
    fieldBuyer: "Comprador",
    fieldSeller: "Vendedor",
    noSymbol: "sem símbolo",
  },

  wallet: {
    categories: { statement: "Extrato", charges: "Cobranças", agent: "Agente", account: "Conta" },
    kinds: {
      wallet_created: "Carteira criada",
      transfer: "Transferência",
      agent_payment: "Pagamento por agente",
      charge_created: "Cobrança criada",
      charge_paid: "Cobrança paga",
      charge_revoked: "Cobrança cancelada",
      agent_added: "Agente adicionado",
      agent_limits_changed: "Limites do agente alterados",
      agent_renewed: "Agente renovado",
      agent_revoked: "Agente revogado",
      passkey_added: "Dispositivo (passkey) adicionado",
      passkey_removed: "Dispositivo (passkey) removido",
      policy_changed: "Política de aprovação e limites diários alterados",
      alias_registered: "Chave de pagamento registrada",
      alias_released: "Chave de pagamento liberada",
      charge_session_opened: "Sessão de cobranças aberta",
      charge_session_closed: "Sessão de cobranças encerrada",
      delegation_approved: "Delegação de token aprovada",
      delegation_revoked: "Delegação de token revogada",
      delegation_expired: "Delegação de token encerrada",
      token_approval: "Aprovação de token (versão anterior do programa)",
      program_config: "Configuração do programa",
      unknown_instruction: "Instrução não decodificada",
    } as Record<string, string>,
    kindProposal: {
      transfer: "Pagamento aprovado a pedido de um agente",
      agent_limits_changed: "Limites do agente alterados a pedido do agente",
      agent_renewed: "Agente renovado a pedido do agente",
    } as Record<string, string>,
    agentOf: "Agente de {wallet}",
    agentFor: "Agente {agent} de {wallet}",
    baseUnits: "unidades base",
    eyebrow: "Wallet",
    title: "Registros da Niara Wallet",
    lede:
      "Cada transação on-chain bem-sucedida da Niara Wallet (carteira como serviço): entradas e saídas de dinheiro, cobranças, o que os agentes fizeram e como as carteiras são configuradas. Mais recentes primeiro; cada registro tem o link da transação no explorador da rede.",
    source: "Lido diretamente da blockchain pelo indexador do Register: nada vem dos servidores da Wallet.",
    privacy: "Só aparecem dados on-chain. Contatos (criptografados de ponta a ponta), KYC, e-mail e nomes de dispositivos não estão na blockchain e nunca aparecem aqui.",
    testnetBadge: "TESTNET — tokens de teste, sem valor real",
    testnet: "TESTNET",
    filterCategory: "Categoria",
    filterAll: "Todos",
    filterAsset: "Ativo",
    assetAll: "Todos os ativos",
    filterFrom: "De",
    filterTo: "Até",
    filterWallet: "Endereço",
    walletPlaceholder: "Carteira, pagador, recebedor ou agente",
    apply: "Aplicar",
    clear: "Limpar filtros",
    ignored: "Um valor de filtro não era válido e foi ignorado:",
    datesNote: "As datas são dias de São Paulo (horário de Brasília).",
    datePlaceholder: "AAAA-MM-DD",
    empty: "Nenhum registro da Wallet corresponde.",
    notConnected: "O banco de dados do Register não está conectado nesta instância. Isso não significa que não haja registros.",
    notMigrated: "O livro da Wallet ainda não está disponível nesta instância (a tabela do banco de dados não foi criada).",
    unreachable: "Não foi possível acessar o banco de dados do Register agora. Tente novamente em instantes.",
    older: "Registros anteriores",
    newest: "Voltar aos mais recentes",
    sidePaying: "Lado pagador",
    sideReceiving: "Lado recebedor",
    sideWallet: "Carteira",
    from: "De",
    to: "Para",
    orbLabel: "Nia-Orb: um agente de IA agiu",
    orbNote: "O Nia-Orb marca, nos dois lados, todo registro iniciado por um agente de IA ou que configurou um agente.",
    unitsNote:
      "Os valores estão nas unidades do próprio ativo, com o símbolo gravado nos metadados on-chain do token. Um token sem metadados mostra seu endereço curto; um valor cujas casas decimais não são conhecidas aparece em unidades base.",
    txEyebrow: "Wallet · transação",
    txTitle: "Transação da Wallet",
    txBack: "Todos os registros da Wallet",
    txOpenExplorer: "Abrir no explorador",
    txNotIndexedTitle: "Ainda não indexada",
    txNotIndexedText:
      "O Register não tem registro da Wallet para esta transação. Ele lê apenas dados finalizados, então uma transação nova aparece alguns minutos depois de entrar na rede; uma transação que falhou, ou que não é da Niara Wallet, nunca aparece.",
    txInstructions: "Instruções desta transação",
    fieldNetwork: "Rede",
    fieldSignature: "Assinatura",
    fieldSlot: "Slot",
    fieldTime: "Data e hora",
    fieldInstruction: "Instrução",
    fieldPosition: "Posição",
    fieldCategories: "Categorias",
    fieldAgent: "Agente",
    fieldReference: "Referência",
    fieldProgram: "Programa",
    fieldDetails: "Detalhes on-chain",
    positionTop: "instrução {ix}",
    positionInner: "instrução {ix}, chamada {inner} (de outro programa)",
  },

  signing: {
    eyebrow: "Assinatura de documentos",
    title: "Prove que um documento é original",
    lede:
      "Assine um PDF com seu certificado ICP-Brasil ou da UE (eIDAS) (PAdES) ou registre qualquer arquivo, e grave a impressão digital dele on-chain. Você recebe um recibo intransferível na carteira e um pacote de prova com uma credencial verificável W3C. O documento nunca sai do seu navegador.",
    contractPrefix: "O contrato de registro de assinaturas (",
    contractSuffix:
      ") é o mesmo contrato na Ethereum Sepolia, na Base Sepolia, na Robinhood Chain Testnet, na HyperEVM Testnet e na Tempo Testnet. O hash é calculado no seu navegador e cada assinatura vira uma transação de verdade, verificável no explorador da rede: ",
    historyTitle: "Documentos já registrados",
    historyLede:
      "Espelho de todos os documentos registrados na Ethereum Sepolia, na Base Sepolia, na Robinhood Chain Testnet, na HyperEVM Testnet, na Tempo Testnet e na Solana Devnet, mais recentes primeiro. Cada registro aponta para a transação no explorador da própria rede — menos na HyperEVM Testnet, que não tem explorador público funcionando: lá o link abre uma página que lê a transação na hora, direto do RPC oficial da rede.",
    hyperEvmReader: "HyperEVM (lido do RPC)",
    solanaPrefix: "O programa na Solana (",
    solanaSuffix:
      ") segue as mesmas regras na devnet da Solana: commit-reveal, um registro imutável por documento e carteira, com o rent pago pela própria carteira de quem assina — a Niara nunca guarda o documento nem as chaves.",
    empty: "Nenhum documento registrado ainda.",
    historyV2Title: "Documentos registrados",
    historyV2Lede:
      "Registros do registro atual: só a impressão digital, o esquema do hash e o recibo são públicos. Nomes e tipos ficam com cada titular.",
    privateDocument: "Documento privado",
    privateName: "nome privado",
    receiptLabel: "recibo",
    verifyLabel: "verificar",
    legacyHistoryTitle: "Versão anterior (nome e tipo públicos)",
    disconnected:
      "O indexador ainda não está conectado a um Postgres nesta instância. Isto não significa ausência de documentos — significa que a leitura ainda não foi ligada.",
  },

  register: {
    networkTitle: "Rede",
    modeTitle: "Documento",
    modeSign: "Assinar um PDF com certificado digital (ICP-Brasil ou UE)",
    modeSignHint: "Assinatura PAdES feita no seu navegador, com seu arquivo de certificado, token ou cartão",
    modeSigned: "PDF já assinado",
    modeSignedHint: "Um PDF que já tem assinaturas PAdES",
    modeOther: "Outro arquivo",
    modeOtherHint: "Registrado com um salt privado; sem assinatura digital embutida",
    choosePdf: "Escolha o PDF",
    chooseFile: "Escolha o arquivo",
    computing: "Lendo o arquivo no seu navegador...",
    file: "Arquivo:",
    privacyNote:
      "Nada é enviado: o arquivo fica no seu navegador. On-chain vai só a impressão digital, mais um compromisso com o nome e o tipo que não pode ser lido sem o seu salt.",
    alreadyHint: "Já registrou este arquivo antes? O pacote de prova é a única forma de encontrar aquele registro.",
    alreadyHintLink: "confira em Verificar",
    lookupRunning: "Procurando este arquivo nas seis redes...",
    lookupFound: "Este arquivo já está registrado on-chain:",
    lookupV1: "versão anterior (nome e tipo públicos)",
    lookupV2: "PDF assinado",
    lookupNotCounted: "não contado (contrato v2 antigo depois da aposentadoria)",
    lookupNone: "Este arquivo não está registrado em nenhuma das seis redes.",
    lookupNoneSalted:
      "Não encontrado nas seis redes como PDF assinado nem como registro antigo. Registros com salt não podem ser encontrados só com o arquivo (é isso que os mantém privados): só o pacote de prova os encontra.",
    lookupFailed: "Não foi possível consultar:",
    seenHere: "Este arquivo já foi registrado a partir deste navegador:",
    seenHereSalted:
      "Registrar de novo cria um registro novo e independente, com outro salt. O primeiro registro continua sendo a prova que vale.",
    metaTitle: "Documento",
    metaHint:
      "O nome fica privado: só um compromisso com salt vai para a blockchain, e ele entra no seu pacote de prova para você provar depois. O tipo é público e aparece no registro.",
    nameField: "Nome do documento (privado)",
    typeField: "Tipo do documento (público)",
    namePlaceholder: 'ex.: "Ata de reunião de sócios — 10/09/2026"',
    typePlaceholder: "Escolha o tipo",
    nameTypeRequired: "Preencha o nome e escolha o tipo para registrar.",
    recordHashTitle: "Hash do registro (o que vai on-chain)",
    schemeSigned: "SHA-256 do PDF assinado. A assinatura torna impossível adivinhá-lo a partir de um modelo.",
    schemeSalted: "SHA-256 de salt + hash do arquivo. Sem o seu salt ninguém liga o registro ao arquivo.",
    connect: "Conectar carteira",
    connecting: "Conectando...",
    checking: "Consultando a rede...",
    register: "Registrar e receber o recibo",
    waiting: "Confirme na carteira e aguarde a transação...",
    phaseCommit: "Passo 1 de 2: confirme o compromisso na carteira (ele não revela nada sobre o documento)...",
    phaseWait: "Aguardando o próximo bloco para revelar...",
    phaseReveal: "Passo 2 de 2: confirme o registro na carteira...",
    commitRevealNote:
      "O registro pede duas confirmações na carteira: primeiro um compromisso, depois o registro em um bloco seguinte. Assim, quem vir sua transação pendente não consegue registrar o documento antes de você.",
    commitExpired: "O compromisso expirou (vale por 24 horas). Registre de novo para criar outro.",
    alreadyRecordedByYou: "Esta carteira já registrou este documento:",
    alsoRegisteredBy:
      "Outras carteiras também registraram este documento. Isso não impede o seu registro: ele será um registro separado, seu. Registrado por:",
    commitNotFound: "A transação do compromisso foi enviada, mas a rede ainda não a mostra. Tente de novo em alguns segundos.",
    revealTimeout: "A rede não avançou além do compromisso a tempo. Clique em registrar de novo: o compromisso é reaproveitado.",
    connectedWallet: "Carteira conectada:",
    chooseWallet: "Escolha a carteira",
    chooseWalletHintEvm:
      "Escolha a carteira EVM com a conta e o saldo de teste que você quer usar. Nada se conecta até você escolher.",
    chooseWalletHintSolana:
      "Escolha a carteira Solana com a conta que você quer usar. Nada se conecta até você escolher.",
    lastUsed: "última usada",
    blockedWallets: "Não aceitas na Niara (fora da lista de carteiras revisadas):",
    notInstalled: "Não instaladas",
    noWalletFound: "Nenhuma carteira compatível foi encontrada neste navegador. Instale uma destas e recarregue a página:",
    unlistedWallet: "{name} não está na lista de carteiras aceitas pela Niara. A conexão foi encerrada; escolha uma carteira da lista.",
    walletConnect: "WalletConnect (celular, tablet ou QR code)",
    walletConnectHint:
      "Conecte a carteira do seu celular ou tablet, ou leia o QR code com ela a partir de um computador. Só carteiras da lista da Niara são aceitas.",
    openInApp: "No celular ou tablet",
    openInAppHint:
      "Abra esta página dentro do app da sua carteira (o navegador dele conecta como uma extensão). Lá você escolhe o arquivo de novo.",
    changeWallet: "trocar carteira",
    cancel: "Cancelar",
    alreadyRecorded: "Este registro já existe nesta rede.",
    alreadyRecordedV1: "Este arquivo foi registrado na versão anterior do Register (nome e tipo públicos).",
    notDeployed:
      "O novo registro ainda não foi publicado nesta rede. Escolha outra rede ou aguarde o deploy.",
    noReceiptConfig: "Os recibos ainda não foram configurados na Solana.",
    noWallet: "Nenhuma carteira EVM detectada. Instale a MetaMask (ou uma carteira compatível).",
    wrongNetwork:
      "Sua carteira ficou em {chain} e não trocou para {expected}. Troque para {expected} na carteira (ou escolha {chain} acima) e tente de novo. Se houver mais de uma carteira instalada, veja qual respondeu.",
    contractNotOnWallet:
      "A conexão da sua carteira não enxerga o registro nesta rede. Confira o RPC da rede na carteira e tente de novo.",
    noSolanaWallet: "Nenhuma carteira Solana detectada. Instale a Phantom (ou a Solflare).",
    walletEvm: "MetaMask ou compatível",
    walletSolana: "Phantom ou Solflare",
    rejected: "A solicitação foi recusada na carteira.",
    error: "Não foi possível registrar o documento.",
    success: "Registrado. O recibo está na sua carteira.",
    receiptEvm: "Recibo intransferível (ERC-721 + ERC-5192), token id",
    receiptSolana: "Recibo intransferível (NFT comprimido, coleção congelada), asset id",
    receiptWalletNote:
      "Aparece nas carteiras que listam NFTs (na Solana, só com RPC que suporte a DAS API). Não pode ser transferido, nem por você.",
    receiptWalletNoteEvm:
      "Ele já está na sua carteira (on-chain). A MetaMask não lista NFTs de testnet sozinha: use o botão abaixo para mostrá-lo lá. Não pode ser transferido, nem por você.",
    addToWallet: "Mostrar o recibo na minha carteira",
    addToWalletDone: "Adicionado à sua carteira",
    addToWalletManual: "Sua carteira não aceitou o pedido. Adicione manualmente (NFTs → Importar NFT):",
    viewTx: "ver transação",
    verifyLink: "abrir a página de verificação",
    networks: {
      sepolia: "Ethereum Sepolia",
      "base-sepolia": "Base Sepolia",
      "robinhood-testnet": "Robinhood Chain Testnet",
      "hyperevm-testnet": "HyperEVM Testnet",
      "tempo-testnet": "Tempo Testnet",
      "solana-devnet": "Solana Devnet",
    },
  },

  pades: {
    frameworkTitle: "País / marco legal do seu certificado",
    frameworkPlaceholder: "Selecione o país / padrão do certificado…",
    frameworkRequired: "Escolha o país / padrão do seu certificado digital para continuar.",
    frameworkBr: "Brasil — ICP-Brasil",
    frameworkEu: "União Europeia — eIDAS",
    sourceFileEu: "Arquivo do certificado (.pfx / .p12)",
    sourceDeviceEu: "Cartão inteligente, token, cartão de identidade eletrônico ou certificado instalado",
    euLevelNote:
      "Uma assinatura eletrônica qualificada (QES) exige a chave num dispositivo qualificado: cartão inteligente, token ou cartão de identidade eletrônico. Com um arquivo de certificado, o resultado é no máximo uma assinatura avançada com certificado qualificado.",
    policyNoteEu:
      "PAdES baseline B-B (ETSI EN 319 142-1), sem carimbo do tempo. Confira no validador DSS da Comissão Europeia.",
    sourceTitle: "Certificado",
    sourceA1: "Arquivo A1 (.pfx / .p12)",
    sourceA3: "Token A3 ou certificado instalado",
    sourceA3Hint: "Usa o componente Web PKI (gratuito em localhost; em produção exige licença da Lacuna).",
    pfxFile: "Arquivo do certificado",
    password: "Senha",
    open: "Abrir certificado",
    opening: "Abrindo...",
    wrongPassword: "Senha incorreta, ou o arquivo está danificado ou não é um certificado.",
    missingMac:
      "Este arquivo não tem verificação de integridade (MAC), e alterações nele não podem ser detectadas. Exporte o certificado novamente com uma senha.",
    listA3: "Listar certificados",
    listing: "Procurando certificados...",
    webPkiMissing: "O componente Web PKI não está instalado.",
    installWebPki: "Instalar o Web PKI",
    noCertificates: "Nenhum certificado encontrado.",
    icpBadge: "ICP-Brasil",
    signerLabel: "Signatário:",
    validUntil: "válido até",
    reason: "Motivo (opcional, vai dentro da assinatura)",
    sign: "Assinar PDF",
    signing: "Assinando no seu navegador...",
    signed: "PDF assinado. Baixe-o: o arquivo que você guarda é o que fica registrado.",
    download: "Baixar PDF assinado",
    signError: "Não foi possível assinar o PDF.",
    keyNote:
      "Sua chave privada nunca sai do seu computador: o arquivo A1 é aberto só nesta aba e a chave A3 fica no token.",
    policyNote:
      "Política ICP-Brasil PA_PAdES_AD_RB_v1_3 (sem carimbo do tempo). O Adobe Acrobat lista esse tipo de assinatura como desconhecido; confira no verificador do ITI.",
    reportTitle: "Assinaturas neste PDF",
    noSignatures: "Este PDF não tem assinaturas digitais.",
    valid: "válida",
    invalid: "INVÁLIDA",
    modified: "arquivo alterado depois desta assinatura",
    coversAll: "cobre o arquivo inteiro",
    chainIcp: "encadeia até a",
    chainIncomplete: "cadeia não incluída no arquivo",
    chainUntrusted: "não encadeia até a ICP-Brasil nem às listas de confiança da UE",
    chainEu: "lista de confiança da UE",
    levelQes: "assinatura eletrônica qualificada (QES)",
    levelAdesqc: "assinatura avançada com certificado qualificado",
    levelNotQualified: "certificado não declarado qualificado para este uso",
    seal: "selo eletrônico",
    policy: "política",
    noPolicy: "nenhuma política ICP-Brasil declarada",
    padesBaseline: "PAdES baseline (ETSI)",
    revocationNote:
      "A revogação (LCR/OCSP) não é verificada aqui. Para a validação oficial, use o verificador do ITI:",
    itiLink: "validar.iti.gov.br",
    revocationNoteEu:
      "Resultado UE: pelas listas de confiança da UE ({list}), sem o histórico de status, os qualificadores das listas, a revogação ou carimbos do tempo. A referência é o validador da Comissão Europeia:",
    dssLink: "validador DSS da UE",
  },

  proof: {
    title: "Pacote de prova",
    lede:
      "A Niara não guarda cópia do seu documento, do salt nem do nome. Tudo o que é preciso para provar este registro depois vai neste pacote, salvo automaticamente quando o registro é feito. Se quiser, acrescente a assinatura da sua carteira (uma apresentação do titular); o pacote é salvo de novo.",
    saltWarning:
      "Sem este pacote, um registro com salt não pode ser verificado de novo: o salt só existe aqui.",
    issue: "Obter credencial verificável (W3C VC 2.0)",
    issuing: "Emitindo...",
    issued: "Credencial emitida pela Niara (did:web), assinada com JOSE.",
    issuerDown: "O emissor de credenciais não está configurado nesta instância.",
    issueError: "Não foi possível emitir a credencial.",
    present: "Acrescentar a assinatura da carteira (opcional)",
    presenting: "Aguardando a assinatura na carteira...",
    presented: "Apresentação assinada pela sua carteira.",
    presentEvmNote:
      "Na EVM a apresentação é assinada com EIP-712 (EthereumEip712Signature2021, rascunho do W3C CCG, não uma Recomendação W3C).",
    download: "Baixar pacote de prova (.json)",
    downloadAgain: "Baixar o pacote de prova de novo",
    autoSaved:
      "Pacote de prova salvo nos seus downloads ({file}). Guarde-o junto com o arquivo: é a única forma de provar este registro depois.",
    downloadPdf: "Baixar o PDF assinado de novo",
  },

  verify: {
    eyebrow: "Verificação",
    title: "Verificar um registro",
    lede:
      "Confira um documento contra o que está on-chain. Tudo roda no seu navegador: o arquivo e o pacote de prova não são enviados.",
    hashField: "Hash do registro",
    networkField: "Rede",
    go: "Consultar",
    invalidHash: "Informe um hash de 64 dígitos hexadecimais.",
    recordTitle: "Registro on-chain",
    notFound: "Nenhum registro com este hash nesta rede.",
    notDeployed: "O novo registro ainda não foi publicado nesta rede.",
    rpcDown: "Não foi possível ler a rede agora. Tente de novo em instantes.",
    signer: "Signatário",
    registeredAt: "Registrado em",
    scheme: "Esquema do hash",
    schemeSigned: "SHA-256 de um PDF assinado",
    schemeSalted: "SHA-256 com salt",
    documentType: "Tipo do documento",
    metadata: "Nome do documento",
    metadataNone: "nenhum compromisso",
    metadataPrivate: "privado: solte o pacote de prova abaixo para ver e conferir o nome e o nome do arquivo",
    registration: "Registro",
    registrationV3: "commit-reveal (v3): o signatário se comprometeu antes de revelar, então o registro não podia ser tomado pelo mempool",
    registrationV2: "transação única (v2, antes do commit-reveal)",
    orb: "Análise ORB",
    orbYes: "sim, atestada pela chave do ORB · hash do relatório",
    orbNo: "não",
    recordsTitle: "{n} registros deste documento",
    recordsNote:
      "Cada carteira que registra um documento ganha o próprio registro. A lista mostra quem registrou e quando; quem assinou um PDF PAdES está dentro do PDF.",
    recordN: "Registro {i}",
    useForCheck: "Conferir o pacote de prova com este registro",
    checkingAgainst: "A conferência abaixo usa este registro.",
    retiredV2Title: "Não contado",
    retiredV2:
      "Feito no contrato v2 antigo depois que a Niara o substituiu nesta rede. A v2 não pode ser pausada e não tinha commit-reveal, então este registro não veio do Niara Register e pode ser uma cópia tirada do mempool.",
    receipt: "Recibo",
    legacyTitle: "Registro da versão anterior",
    legacyNote: "Registrado antes da v2: nome e tipo são públicos on-chain.",
    dropTitle: "Confira seus arquivos",
    dropLede: "Solte o documento e/ou o pacote de prova (.json). Nada sai do seu navegador.",
    chooseFiles: "Escolher arquivos",
    fileMatches: "O documento corresponde a este registro.",
    fileDoesNotMatch: "O documento NÃO corresponde a este registro.",
    needSalt: "Este registro usa salt: adicione o pacote de prova para conferir o documento.",
    metaMatches: "Nome e tipo conferem com o compromisso on-chain:",
    fileNameChecked: "Arquivo conferido:",
    fileNameDeclared: "Nome do arquivo informado no pacote de prova (não fica on-chain, por privacidade):",
    metaDoesNotMatch: "Nome e tipo do pacote NÃO conferem com o compromisso on-chain.",
    vcValid: "Assinatura da credencial válida, emitida por",
    vcInvalid: "Assinatura da credencial INVÁLIDA:",
    vcMismatch: "A credencial é sobre outro registro.",
    vpValid: "Apresentação assinada pela carteira titular",
    vpInvalid: "Assinatura da apresentação INVÁLIDA:",
    x5c: "O emissor anexou uma cadeia de certificados (x5c).",
    issueFromPackage: "Obter a credencial verificável para este pacote",
    issuingFromPackage: "Emitindo...",
    issuedFromPackage: "Credencial emitida. Baixe o pacote atualizado e guarde-o no lugar do antigo.",
    downloadUpdated: "Baixar pacote de prova atualizado (.json)",
  },

  etr: {
    eyebrow: "Registros transferíveis",
    title: "Registros eletrônicos transferíveis",
    lede:
      "Notas promissórias, conhecimentos de embarque, certificados de depósito: documentos cujo portador tem direitos. O registro existe uma única vez, é controlado por uma carteira de cada vez e passa de mão em mão on-chain.",
    mletrNote:
      "Desenhado para seguir a Lei Modelo da UNCITRAL sobre Registros Eletrônicos Transferíveis (MLETR): singularidade, controle exclusivo, integridade, aditamento, apresentação e extinção. A MLETR só tem efeito jurídico onde um país a promulgou, e o Brasil não promulgou: isto não é uma afirmação de conformidade legal.",
    issueTitle: "Emitir um registro",
    documentFile: "Documento (de preferência o PDF assinado)",
    holder: "Primeiro portador (endereço da carteira)",
    issue: "Emitir",
    lookupTitle: "Abrir um registro",
    originalHash: "Hash do documento original",
    open: "Abrir",
    notFound: "Nenhum registro transferível com este hash nesta rede.",
    notDeployed: "Os registros transferíveis ainda não foram publicados nesta rede.",
    issuer: "Emissor",
    controller: "Quem tem o controle",
    version: "Versão",
    status: "Situação",
    statuses: { active: "ativo", surrendered: "apresentado ao emissor", terminated: "extinto" },
    currentHash: "Hash da versão atual",
    pending: "Aditamento pendente",
    actionsTitle: "O que sua carteira pode fazer",
    noActions: "Conecte a carteira do emissor ou de quem tem o controle.",
    transferTo: "Transferir o controle para",
    transfer: "Transferir controle",
    amendFile: "Nova versão do documento",
    propose: "Propor aditamento",
    cancel: "Cancelar proposta",
    accept: "Aceitar aditamento",
    surrender: "Apresentar ao emissor",
    terminate: "Extinguir",
    reasons: { 0: "cumprido", 1: "substituído por papel", 2: "outro" },
    done: "Feito.",
    connectFirst: "Conectar carteira",
  },

  phrases: {
    offering_created:
      "Oferta {offering} criada diretamente pelo emissor {issuer} — meta de {minTarget} a {maxTarget} {currency}, {pricePerShare} {currency} por cota, encerra em {deadline}",
    investment:
      "Investidor {investor} aportou {amount} {currency} na oferta {offering}",
    offering_closed:
      "Oferta {offering} {outcome} — {totalRaised} {currency} arrecadados",
    offering_cancelled: "Oferta {offering} foi cancelada",
    shares_redeemed:
      "Investidor {investor} resgatou {shares} cotas na oferta {offering}",
    funds_released:
      "{issuerAmount} {currency} liberados ao emissor {issuer}, {fee} {currency} de taxa do protocolo ({protocol}), na oferta {offering}",
    refund:
      "Investidor {investor} reembolsado em {amount} {currency} na oferta {offering}",
  },

  outcomes: {
    success: "encerrada com sucesso",
    failure: "encerrada sem atingir a meta",
    unknown: "encerrada com desfecho indeterminado",
  },

  entry: {
    numberPrefix: "nº",
    confirmed: "confirmado on-chain",
    awaitingConfirmation: "aguardando confirmação",
    signedOnchain: "Assinado on-chain",
    pending: "Aguardando confirmação",
    viewOnSepolia: "ver na Sepolia",
    viewOnSolana: "ver no Solana Explorer",
    viewOnBase: "ver no BaseScan",
    viewOnRobinhood: "ver no Robinhood Explorer",
    viewOnHyperEvm: "verificar on-chain",
    networkHyperEvm: "HyperEVM Testnet",
    viewOnTempo: "ver no Tempo Explorer",
    networkTempo: "Tempo Testnet",
    networkSepolia: "Ethereum Sepolia",
    networkSolana: "Solana Devnet",
    networkBase: "Base Sepolia",
    networkRobinhood: "Robinhood Chain Testnet",
    hash: "hash",
    signer: "assinante",
  },

  events: {
    "Oferta criada": "Oferta criada",
    Aporte: "Aporte",
    "Oferta encerrada": "Oferta encerrada",
    "Oferta cancelada": "Oferta cancelada",
    "Resgate de cotas": "Resgate de cotas",
    "Recursos liberados": "Recursos liberados",
    Reembolso: "Reembolso",
    "Documento assinado": "Documento assinado",
  },

  loading: "Carregando...",

  documentTypes: {
    NDA: "NDA",
    "Contrato de Locação": "Contrato de Locação",
    Ata: "Ata",
  },

  currencies: {
    mBRL: "MockBRL",
  },

  explorer: {
    eyebrowTx: "Transação",
    eyebrowAddress: "Endereço",
    sourcePrefix: "Lido na hora do RPC oficial da ",
    sourceSuffix:
      " quando esta página carregou — não do banco da Niara. Qualquer pessoa pode repetir a mesma consulta (veja abaixo).",
    status: "Status",
    success: "Sucesso",
    reverted: "Revertida — nada foi registrado",
    pending: "Pendente — ainda não incluída em um bloco",
    block: "Bloco",
    confirmations: "confirmações",
    blockTime: "Data do bloco",
    from: "De (quem assinou)",
    to: "Para",
    niaraContract: "contrato do Niara Register",
    createdContract: "Contrato criado",
    gasUsed: "Gás usado",
    recordTitle: "Documento registrado — evento DocumentoRegistrado",
    document: "Documento",
    type: "Tipo",
    documentHash: "Hash SHA-256",
    signer: "Assinante",
    recordedAt: "Registrado em",
    checkTitle: "Conferido agora no contrato — verificar(hash)",
    matches:
      "O contrato confirma este registro: mesmo hash, mesmo assinante e mesma data. Ele não pode ser alterado nem sobrescrito.",
    mismatch:
      "O contrato devolve hoje dados diferentes do evento acima para este hash.",
    checkFailed:
      "O RPC não respondeu à chamada verificar(hash) agora. O evento acima continua on-chain; recarregue para tentar de novo.",
    noRecord:
      "Esta transação não emitiu o evento DocumentoRegistrado do contrato do Niara Register.",
    deployText:
      "Deploy do contrato do Niara Register (RegistroAssinaturas) nesta rede.",
    notFoundTitle: "Transação não encontrada",
    notFoundText:
      "O RPC da rede não conhece este hash de transação. Confira o hash e a rede.",
    rpcTitle: "A rede não respondeu",
    rpcText:
      "O RPC oficial está indisponível ou limitando requisições agora. Não há nada de errado com o registro — recarregue em alguns segundos.",
    accountType: "Tipo",
    contractAccount: "Contrato",
    plainAccount: "Conta (sem código)",
    codeSize: "Tamanho do bytecode",
    bytes: "bytes",
    nonce: "Transações enviadas (nonce)",
    deployTx: "Transação de deploy",
    recordsTitle: "Documentos registrados nesta rede",
    recordsLede:
      "Do indexador do Niara Register (espelho dos eventos do contrato). Cada um abre a transação lida na hora do RPC.",
    checkYourselfTitle: "Confira você mesmo",
    checkYourselfText: "Os mesmos dados, direto da rede, sem nenhum código da Niara no meio:",
    back: "Voltar para Assinatura de documentos",
  },

  notFound: {
    title: "Página não encontrada",
    text: "O endereço que você tentou não existe no Niara Register.",
    back: "Voltar para o início",
  },

  error: {
    title: "Algo deu errado",
    text:
      "Não foi possível carregar esta página. O registro em si está on-chain e não foi afetado — só esta visualização falhou.",
    retry: "Tentar de novo",
  },

  meta: {
    title: "Niara Register",
    description:
      "Livro de registro de transações e assinaturas da Niara — provas on-chain, consultáveis e verificáveis.",
  },
};

export const dictionaries = { en, pt };
