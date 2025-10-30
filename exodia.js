/**
 * exodia.js (updated with on-page compile + verify)
 *
 * New behavior added:
 *  - Compile Solidity on-page (solc-js) including import resolution for OpenZeppelin (v4.9.3) by fetching files from raw.githubusercontent
 *  - Produces real ABI, creation bytecode and deployed/runtime bytecode (evm.deployedBytecode)
 *  - Adds "Verify on-chain" capability per-chain: fetches on-chain bytecode for a deployed/predicted address and compares to compiled runtime bytecode
 *  - Only saves token metadata (to localStorage for Bridge usage) after compilation (ABI/bytecode captured); saved metadata now includes abi, bytecode and compiledAt timestamp
 *
 * Notes/limitations:
 *  - The import resolver fetches OpenZeppelin sources from the v4.9.3 tag. If your contract imports non-OpenZeppelin libs, add resolvers accordingly.
 *  - Verification comparison is best-effort: it compares compiled deployedBytecode prefix with on-chain code. Some metadata differences may cause non-exact matches.
 */

(function () {
  // --- Chain metadata (10 chains) ---
  const CHAINS = [
    { name: 'Ethereum', short: 'eth', chainId: 1, rpc: 'https://rpc.ankr.com/eth', native: 'ETH' },
    { name: 'Sepolia', short: 'sepolia', chainId: 11155111, rpc: 'https://rpc.sepolia.org', native: 'ETH' },
    { name: 'BNB Smart Chain', short: 'bsc', chainId: 56, rpc: 'https://bsc-dataseed.binance.org/', native: 'BNB' },
    { name: 'Polygon', short: 'polygon', chainId: 137, rpc: 'https://rpc.ankr.com/polygon', native: 'MATIC' },
    { name: 'Avalanche C-Chain', short: 'avax', chainId: 43114, rpc: 'https://api.avax.network/ext/bc/C/rpc', native: 'AVAX' },
    { name: 'Fantom', short: 'fantom', chainId: 250, rpc: 'https://rpc.ftm.tools', native: 'FTM' },
    { name: 'Optimism', short: 'optimism', chainId: 10, rpc: 'https://mainnet.optimism.io', native: 'ETH' },
    { name: 'Arbitrum', short: 'arbitrum', chainId: 42161, rpc: 'https://arb1.arbitrum.io/rpc', native: 'ETH' },
    { name: 'Base', short: 'base', chainId: 8453, rpc: 'https://mainnet.base.org', native: 'ETH' },
    { name: 'Zora', short: 'zora', chainId: 7777777, rpc: 'https://rpc.zora.co', native: 'ETH' }
  ];

  // --- DOM references ---
  const chainList = document.getElementById('chainList');
  const perChainResults = document.getElementById('perChainResults');
  const connectBtn = document.getElementById('connectBtn');
  const statusDisplay = document.getElementById('statusDisplay');
  const rpcOverrideInput = document.getElementById('rpcOverride');

  const tokenNameEl = document.getElementById('tokenName');
  const tokenSymbolEl = document.getElementById('tokenSymbol');
  const tokenDecimalsEl = document.getElementById('tokenDecimals');
  const tokenImageEl = document.getElementById('tokenImage');
  const tokenSupplyEl = document.getElementById('tokenSupply');
  const tokenDescriptionEl = document.getElementById('tokenDescription');
  const tokenPriceEl = document.getElementById('tokenPrice');
  const priceRateEl = document.getElementById('priceRate');

  const generateBtn = document.getElementById('generateBtn');
  const compileBtn = document.getElementById('compileBtn');
  const fillFromDeployedBtn = document.getElementById('fillFromDeployedBtn');
  const manualAddressInput = document.getElementById('manualAddress');

  const pragmaCol = document.getElementById('pragmaCol');
  const bytecodeCol = document.getElementById('bytecodeCol');
  const abiCol = document.getElementById('abiCol');
  const dexCol = document.getElementById('dexCol');

  const addAllBtn = document.getElementById('addAllBtn');
  const downloadScriptBtn = document.getElementById('downloadScriptBtn');
  const logArea = document.getElementById('logArea');

  const exportJsonBtn = document.getElementById('exportJsonBtn');
  const exportXmlBtn = document.getElementById('exportXmlBtn');
  const exportCsvBtn = document.getElementById('exportCsvBtn');

  const supplySummary = document.getElementById('supplySummary');
  const compileStatus = document.getElementById('compileStatus');

  // --- Wallet state ---
  let provider = null;
  let signer = null;
  let connectedAddress = null;

  // Storage key for Bridge center to use
  const STORAGE_KEY = 'exodia_tokens';

  // Supply constraints
  const MIN_SUPPLY = 10_000_000; // 10 million
  const MAX_SUPPLY = 10_000_000_000_000; // 10 trillion

  // Compiler state
  let latestCompilation = null; // { abi, bytecode, deployedBytecode, inputSource, compiledAt }

  function log(msg) {
    const now = new Date().toISOString().replace('T', ' ').split('.')[0];
    logArea.textContent = `${logArea.textContent}\n[${now}] ${msg}`;
    logArea.scrollTop = logArea.scrollHeight;
  }

  // --- Wallet connect ---
  async function connectWallet() {
    if (!window.ethereum) {
      statusDisplay.textContent = 'No EIP-1193 wallet (MetaMask recommended)';
      log('No wallet found');
      return;
    }
    try {
      await window.ethereum.request({ method: 'eth_requestAccounts' });
      provider = new ethers.providers.Web3Provider(window.ethereum);
      signer = provider.getSigner();
      connectedAddress = await signer.getAddress();
      const net = await provider.getNetwork();
      statusDisplay.textContent = `Connected: ${connectedAddress} (chain ${net.chainId})`;
      log(`Connected wallet ${connectedAddress} chain ${net.chainId}`);
      updateSupplySummary();
    } catch (e) {
      statusDisplay.textContent = 'Wallet connection failed';
      log(`Wallet connection failed: ${e.message || e}`);
      console.error(e);
    }
  }
  connectBtn.addEventListener('click', connectWallet);

  // --- Persist token metadata for Bridge Center ---
  function saveTokenMetadataToken(tokenMeta) {
    const existing = JSON.parse(localStorage.getItem(STORAGE_KEY) || '[]');
    const foundIndex = existing.findIndex(e => e.chainId === tokenMeta.chainId && e.address && tokenMeta.address && e.address.toLowerCase() === tokenMeta.address.toLowerCase());
    if (foundIndex >= 0) {
      existing[foundIndex] = { ...existing[foundIndex], ...tokenMeta, updatedAt: new Date().toISOString() };
    } else {
      existing.push({ ...tokenMeta, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
    }
    localStorage.setItem(STORAGE_KEY, JSON.stringify(existing, null, 2));
    log(`Saved token metadata for ${tokenMeta.symbol} on ${tokenMeta.chainShort} (${tokenMeta.address})`);
  }

  function readSavedTokens() {
    try {
      return JSON.parse(localStorage.getItem(STORAGE_KEY) || '[]');
    } catch (e) {
      return [];
    }
  }

  // --- UI: render chain list ---
  function renderChainList() {
    chainList.innerHTML = '';
    CHAINS.forEach(c => {
      const div = document.createElement('div');
      div.className = 'chain-item';
      div.innerHTML = `
        <div>
          <strong>${c.name}</strong>
          <div class="small">Chain ID: ${c.chainId}</div>
        </div>
        <div style="display:flex;flex-direction:column;gap:6px;align-items:flex-end">
          <div class="small">${c.short.toUpperCase()}</div>
          <div style="display:flex;gap:6px">
            <button class="ghost selectBtn" data-short="${c.short}">Select</button>
            <button class="ghost predictBtn" data-short="${c.short}">Predict</button>
          </div>
        </div>
      `;
      chainList.appendChild(div);

      // handlers
      div.querySelector('.selectBtn').addEventListener('click', () => {
        selectChain(c);
      });
      div.querySelector('.predictBtn').addEventListener('click', async () => {
        await generateForChain(c);
      });
    });
  }

  // --- Select chain: populate results area with chain-specific info ---
  function selectChain(chain) {
    const name = tokenNameEl.value || 'Exodia';
    const sym = tokenSymbolEl.value || 'EXO';
    const dec = parseInt(tokenDecimalsEl.value || '18', 10);

    pragmaCol.textContent = generateSoliditySource(name, sym, dec);
    bytecodeCol.textContent = '/* Placeholder: compile with solc to obtain real bytecode */';
    abiCol.textContent = '/* Placeholder ABI */';
    dexCol.textContent = dexSuggestion(chain);
    updateSupplySummary();
    log(`Selected chain ${chain.name}`);
  }

  function dexSuggestion(chain) {
    if (chain.short === 'bsc') return 'PancakeSwap (pancakeswap.finance)';
    if (chain.short === 'polygon') return 'QuickSwap (quickswap.exchange)';
    if (chain.short === 'avax') return 'Trader Joe (traderjoexyz.com)';
    if (chain.short === 'eth' || chain.short === 'sepolia') return 'Uniswap (app.uniswap.org)';
    return 'No recommended DEX';
  }

  // --- Generate Solidity source for Exodia token (imports OpenZeppelin) ---
  function generateSoliditySource(name, symbol, decimals) {
    // Using OpenZeppelin imports; compile resolver will fetch these files from GitHub (v4.9.3)
    return `// SPDX-License-Identifier: MIT
pragma solidity ^0.8.0;

import "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import "@openzeppelin/contracts/access/Ownable.sol";

contract ExodiaToken is ERC20, Ownable {
    constructor(uint256 initialSupply) ERC20("${name}", "${symbol}") {
        _mint(msg.sender, initialSupply);
    }

    // owner mint convenience
    function mint(address to, uint256 amount) external onlyOwner {
        _mint(to, amount);
    }

    function burn(uint256 amount) external {
        _burn(msg.sender, amount);
    }

    // recover ERC20 tokens accidentally sent to this contract
    function recoverERC20(address tokenAddress, uint256 amount) external onlyOwner {
        IERC20(tokenAddress).transfer(owner(), amount);
    }
}
`;
  }

  // --- Import resolver for OpenZeppelin files (v4.9.3) ---
  const OZ_RAW_BASE = 'https://raw.githubusercontent.com/OpenZeppelin/openzeppelin-contracts/v4.9.3/';

  const importCache = new Map(); // key -> contents

  function normalizeImportKey(base, imp) {
    // if imp starts with '@openzeppelin', keep as-is
    if (imp.startsWith('@openzeppelin/')) return imp;
    // relative path: resolve against base
    if (imp.startsWith('./') || imp.startsWith('../')) {
      const baseParts = base.split('/').slice(0, -1); // directory
      const impParts = imp.split('/');
      const out = [];
      for (const p of baseParts) out.push(p);
      for (const p of impParts) {
        if (p === '.' || p === '') continue;
        if (p === '..') out.pop();
        else out.push(p);
      }
      // produce key starting with '@openzeppelin/contracts/...' when base contained it, else raw path
      const key = out.join('/');
      return key;
    }
    // otherwise return as-is
    return imp;
  }

  async function fetchImportRecursively(key, baseKey = null) {
    // key: an import path as appears in source, e.g. "@openzeppelin/contracts/token/ERC20/ERC20.sol"
    const resolvedKey = baseKey ? normalizeImportKey(baseKey, key) : key;
    if (importCache.has(resolvedKey)) return importCache.get(resolvedKey);

    // support only OpenZeppelin imports and relative imports that resolve into OpenZeppelin space
    if (resolvedKey.startsWith('@openzeppelin/')) {
      // map to raw url
      const relative = resolvedKey.replace('@openzeppelin/', '');
      const url = OZ_RAW_BASE + relative;
      const content = await fetchText(url);
      importCache.set(resolvedKey, content);
      // find imports within this file and fetch them recursively
      const imports = extractImports(content);
      for (const imp of imports) {
        // compute the import key as it would appear in solidity import statements
        // Many OpenZeppelin imports are like "../utils/Context.sol"
        // compute normalized import key using resolvedKey as base
        const childKey = normalizeImportKey(resolvedKey, imp);
        if (!importCache.has(childKey)) {
          await fetchImportRecursively(childKey, resolvedKey);
        }
      }
      return content;
    } else {
      // If not OpenZeppelin import, try to fetch directly as raw path (not recommended).
      try {
        const url = resolvedKey; // assume it's a URL
        const content = await fetchText(url);
        importCache.set(resolvedKey, content);
        const imports = extractImports(content);
        for (const imp of imports) {
          const childKey = normalizeImportKey(resolvedKey, imp);
          if (!importCache.has(childKey)) {
            await fetchImportRecursively(childKey, resolvedKey);
          }
        }
        return content;
      } catch (e) {
        importCache.set(resolvedKey, null);
        return null;
      }
    }
  }

  function extractImports(source) {
    const re = /import\s+["']([^"']+)["'];/g;
    const imports = [];
    let m;
    while ((m = re.exec(source)) !== null) {
      imports.push(m[1]);
    }
    return imports;
  }

  async function fetchText(url) {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`Failed to fetch ${url}: ${res.status}`);
    return res.text();
  }

  // --- Compile entry: resolves imports and compiles with solc-js ---
  async function compileSourceAndProduceArtifacts() {
    compileStatus.textContent = 'Preparing sources and resolving imports...';
    const name = tokenNameEl.value || 'Exodia';
    const sym = tokenSymbolEl.value || 'EXO';
    const dec = parseInt(tokenDecimalsEl.value || '18', 10);
    const mainSource = generateSoliditySource(name, sym, dec);

    // prepare sources map: add main file and fetch OpenZeppelin imports recursively
    const sources = {};
    sources['ExodiaToken.sol'] = { content: mainSource };

    // find imports in mainSource
    const imports = extractImports(mainSource);
    // recursively fetch imports
    for (const imp of imports) {
      try {
        await fetchImportRecursively(imp, null);
      } catch (e) {
        console.warn('Import fetch failed', imp, e);
      }
    }

    // put entries from importCache into sources using the exact import path strings
    for (const [key, content] of importCache.entries()) {
      if (content === null) continue;
      // key might be like '@openzeppelin/contracts/token/ERC20/ERC20.sol' or resolved path; include as-is
      sources[key] = { content };
    }

    compileStatus.textContent = 'Compiling with solc-js (in-browser) — this may take a few seconds...';
    log('Starting compilation (solc-js)');

    // Build input object for solc
    const input = {
      language: 'Solidity',
      sources: {},
      settings: {
        optimizer: { enabled: false, runs: 200 },
        outputSelection: {
          '*': {
            '*': ['abi', 'evm.bytecode', 'evm.deployedBytecode']
          }
        }
      }
    };

    // Add all sources (including import keys) into input.sources
    Object.keys(sources).forEach(k => {
      input.sources[k] = { content: sources[k].content };
    });

    try {
      // Call solc compile
      // Many soljson builds expose a global "Module.compile" or "solc" object; try common variants.
      let outputText = null;
      if (window.solc && typeof window.solc.compile === 'function') {
        outputText = window.solc.compile(JSON.stringify(input));
      } else if (typeof Module !== 'undefined') {
        // Some builds expose Module.compile
        if (typeof Module.compile === 'function') {
          outputText = Module.compile(JSON.stringify(input));
        } else if (typeof Module.ccall === 'function') {
          try {
            // attempt to call 'compile' via ccall
            outputText = Module.ccall('compile', 'string', ['string'], [JSON.stringify(input)]);
          } catch (e) {
            throw new Error('solc compile function not available in Module');
          }
        } else {
          throw new Error('No usable solc compile function found in Module');
        }
      } else {
        throw new Error('solc-js not loaded. Ensure soljson script tag is included.');
      }

      const compiled = JSON.parse(outputText);

      // check for errors/warnings
      if (compiled.errors && compiled.errors.length) {
        const errors = compiled.errors.filter(e => e.severity === 'error');
        const warns = compiled.errors.filter(e => e.severity !== 'error');
        if (warns.length) log('Solc warnings: ' + warns.map(w => w.formattedMessage || w.message).join('\n'));
        if (errors.length) {
          compileStatus.textContent = 'Compilation failed: see logs for details';
          log('Compilation errors: ' + errors.map(e => e.formattedMessage || e.message).join('\n'));
          // still try to populate what we can
        } else {
          compileStatus.textContent = 'Compiled with warnings';
        }
      } else {
        compileStatus.textContent = 'Compilation successful';
      }

      // Find our contract within compiled output
      // The contract key may be "ExodiaToken.sol:ExodiaToken" but we iterate to find the ExodiaToken
      let contractAbi = null;
      let creationBytecode = null;
      let deployedBytecode = null;
      for (const sourceName of Object.keys(compiled.contracts || {})) {
        for (const contractName of Object.keys(compiled.contracts[sourceName] || {})) {
          if (contractName === 'ExodiaToken') {
            const obj = compiled.contracts[sourceName][contractName];
            contractAbi = obj.abi;
            creationBytecode = obj.evm?.bytecode?.object || '';
            deployedBytecode = obj.evm?.deployedBytecode?.object || '';
            break;
          }
        }
        if (contractAbi) break;
      }

      if (!contractAbi) {
        compileStatus.textContent = 'Compiled but ExodiaToken not found in output';
        log('Compiled output missing ExodiaToken contract (check sources)');
        latestCompilation = null;
        abiCol.textContent = '/* compile failed or ABI missing */';
        bytecodeCol.textContent = '/* compile failed or bytecode missing */';
        return null;
      }

      // Save compilation artifacts
      latestCompilation = {
        abi: contractAbi,
        bytecode: creationBytecode,
        deployedBytecode: deployedBytecode,
        inputSource: mainSource,
        compiledAt: new Date().toISOString()
      };

      abiCol.textContent = JSON.stringify(contractAbi, null, 2);
      bytecodeCol.textContent = creationBytecode ? `0x${creationBytecode}` : '/* empty */';
      pragmaCol.textContent = mainSource;
      compileStatus.textContent = 'Compiled successfully — ABI & bytecode available';
      log('Compilation success — ABI and bytecode produced');
      return latestCompilation;
    } catch (e) {
      compileStatus.textContent = 'Compilation error: ' + (e.message || e);
      log('Compilation exception: ' + (e.message || e));
      console.error(e);
      latestCompilation = null;
      return null;
    }
  }

  // --- Verify on-chain: compare compiled deployed bytecode to on-chain code ---
  async function verifyContractOnChain(chain, address) {
    if (!address || !ethers.utils.isAddress(address)) {
      return { ok: false, reason: 'Invalid address' };
    }
    if (!latestCompilation || !latestCompilation.deployedBytecode) {
      return { ok: false, reason: 'No compiled deployed bytecode available (compile first)' };
    }
    const rpc = rpcOverrideInput.value.trim() || chain.rpc;
    const jsonProvider = new ethers.providers.JsonRpcProvider(rpc, { name: chain.short, chainId: chain.chainId });
    try {
      const onChainCode = await jsonProvider.getCode(address);
      if (!onChainCode || onChainCode === '0x' || onChainCode === '0x0') {
        return { ok: false, reason: 'No contract deployed at address' };
      }
      const compiledRuntime = latestCompilation.deployedBytecode.startsWith('0x') ? latestCompilation.deployedBytecode : ('0x' + latestCompilation.deployedBytecode);
      // Normalize: remove metadata parts for comparison — naive approach: compare prefix of compiled runtime with onChainCode
      const cmpLen = Math.min(200, compiledRuntime.length, onChainCode.length);
      const prefixCompiled = compiledRuntime.slice(0, cmpLen).toLowerCase();
      const prefixOnChain = onChainCode.slice(0, cmpLen).toLowerCase();
      const exactMatch = onChainCode.toLowerCase() === compiledRuntime.toLowerCase();
      const prefixMatch = prefixOnChain === prefixCompiled;
      if (exactMatch || prefixMatch) {
        return { ok: true, reason: 'On-chain code matches compiled runtime (prefix matched).' };
      }
      // if not match, attempt looser check: compiled runtime inside onChain code
      if (onChainCode.toLowerCase().includes(compiledRuntime.toLowerCase().slice(0, 100))) {
        return { ok: true, reason: 'On-chain code likely matches compiled runtime (found compiled prefix inside on-chain code).' };
      }
      return { ok: false, reason: 'On-chain bytecode does not match compiled runtime bytecode (mismatch).' };
    } catch (e) {
      return { ok: false, reason: 'RPC error: ' + (e.message || e) };
    }
  }

  // --- Supply helpers ---
  function getNominalSupply() {
    const raw = (tokenSupplyEl.value || '').toString().replace(/,/g, '').trim();
    try {
      const n = BigInt(raw || '0');
      return n;
    } catch (e) {
      return BigInt(0);
    }
  }

  function enforceSupplyRange() {
    const nominal = getNominalSupply();
    if (nominal < BigInt(MIN_SUPPLY)) {
      tokenSupplyEl.value = MIN_SUPPLY.toString();
      log(`Nominal supply too low — set to minimum ${MIN_SUPPLY}`);
      return BigInt(MIN_SUPPLY);
    }
    if (nominal > BigInt(MAX_SUPPLY)) {
      tokenSupplyEl.value = MAX_SUPPLY.toString();
      log(`Nominal supply too high — set to maximum ${MAX_SUPPLY}`);
      return BigInt(MAX_SUPPLY);
    }
    return nominal;
  }

  function rawSupplyString() {
    const nominal = enforceSupplyRange();
    const decimals = parseInt(tokenDecimalsEl.value || '18', 10);
    const pow = ethers.BigNumber.from('10').pow(decimals);
    const raw = ethers.BigNumber.from(nominal.toString()).mul(pow);
    return raw.toString(); // full integer string
  }

  function updateSupplySummary() {
    const nominal = enforceSupplyRange();
    const raw = rawSupplyString();
    const owner = connectedAddress || (window.ethereum && window.ethereum.selectedAddress) || 'owner_not_connected';
    const symbol = tokenSymbolEl.value || 'EXO';
    supplySummary.innerHTML = `
      <div class="small">Nominal supply: <strong>${nominal.toString()}</strong> ${symbol}</div>
      <div class="small">Raw supply (units w/decimals): <strong>${raw}</strong></div>
      <div class="small">Owner (will receive total supply): <strong>${owner}</strong></div>
      <div class="small">Token price (USD): <strong>$${(tokenPriceEl.value||'1')}</strong> • Price rate: <strong>${(priceRateEl.value||'1')}</strong></div>
    `;
  }

  tokenSupplyEl.addEventListener('change', updateSupplySummary);
  tokenDecimalsEl.addEventListener('change', updateSupplySummary);
  tokenSymbolEl.addEventListener('change', updateSupplySummary);
  tokenNameEl.addEventListener('change', updateSupplySummary);
  tokenPriceEl.addEventListener('change', updateSupplySummary);
  priceRateEl.addEventListener('change', updateSupplySummary);

  // --- Prediction and per-chain UI generation (includes Compile / Verify / Save) ---
  async function generateForChain(chain) {
    const rpc = rpcOverrideInput.value.trim() || chain.rpc;
    const name = tokenNameEl.value || 'Exodia';
    const sym = tokenSymbolEl.value || 'EXO';
    const dec = parseInt(tokenDecimalsEl.value || '18', 10);

    pragmaCol.textContent = generateSoliditySource(name, sym, dec);
    dexCol.textContent = dexSuggestion(chain);
    abiCol.textContent = '/* ABI placeholder (compile to populate) */';
    bytecodeCol.textContent = '/* Bytecode placeholder (compile to populate) */';
    compileStatus.textContent = 'No compilation for current configuration';

    const existing = document.querySelector(`#per-${chain.short}`);
    if (existing) existing.remove();

    const row = document.createElement('div');
    row.id = `per-${chain.short}`;
    row.className = 'chain-item';
    row.style.display = 'flex';
    row.style.justifyContent = 'space-between';
    row.style.alignItems = 'center';
    row.innerHTML = `
      <div style="flex:1">
        <strong>${chain.name}</strong>
        <div class="small">RPC: ${rpc}</div>
      </div>
      <div style="width:620px;display:flex;gap:8px;align-items:center">
        <input id="pred-${chain.short}" placeholder="predicted or deployed address" style="flex:1;padding:8px;border-radius:8px;background:transparent;border:1px solid rgba(255,255,255,0.04)" />
        <button id="add-${chain.short}">Add</button>
        <button id="compile-and-save-${chain.short}" class="ghost">Compile & Save</button>
        <button id="verify-${chain.short}" class="ghost">Verify On-Chain</button>
        <button class="ghost" id="copy-${chain.short}">Copy</button>
      </div>
    `;
    perChainResults.prepend(row);

    const predInput = document.getElementById(`pred-${chain.short}`);
    const addBtn = document.getElementById(`add-${chain.short}`);
    const compileSaveBtn = document.getElementById(`compile-and-save-${chain.short}`);
    const verifyBtn = document.getElementById(`verify-${chain.short}`);
    const copyBtn = document.getElementById(`copy-${chain.short}`);

    // Attempt to predict using RPC (if possible)
    let predicted = '';
    try {
      let deployer = null;
      if (provider && signer && connectedAddress) {
        deployer = connectedAddress;
      } else if (window.ethereum && window.ethereum.selectedAddress) {
        deployer = window.ethereum.selectedAddress;
      }

      if (deployer) {
        const jsonProvider = new ethers.providers.JsonRpcProvider(rpc, { name: chain.short, chainId: chain.chainId });
        try {
          const nonce = await jsonProvider.getTransactionCount(deployer, 'pending');
          predicted = ethers.utils.getContractAddress({ from: deployer, nonce });
        } catch (rpcErr) {
          log(`RPC nonce read failed for ${chain.short}, generating pseudo address: ${rpcErr.message || rpcErr}`);
          predicted = pseudoPredict(name, sym, chain.chainId);
        }
      } else {
        predicted = pseudoPredict(name, sym, chain.chainId);
      }
      predInput.value = predicted;
      log(`Predicted for ${chain.short}: ${predicted}`);
    } catch (e) {
      console.error(e);
      predInput.value = '';
      log(`Prediction error for ${chain.short}: ${e.message || e}`);
    }

    // Add token -> wallet (requires compiled artifacts present)
    addBtn.addEventListener('click', async () => {
      const addr = predInput.value.trim() || manualAddressInput.value.trim();
      if (!addr) {
        log(`No address to add for ${chain.short}`);
        return;
      }
      if (!latestCompilation || !latestCompilation.abi) {
        log('Please compile the contract first (Compile (solc-js) button) before adding token.');
        compileStatus.textContent = 'Compile required before adding token';
        return;
      }
      await addTokenToWallet(chain, addr);
      // Save metadata (now include ABI & bytecode)
      const tokenMeta = {
        chainShort: chain.short,
        chainId: chain.chainId,
        chainName: chain.name,
        address: addr,
        symbol: tokenSymbolEl.value || 'EXO',
        decimals: parseInt(tokenDecimalsEl.value || '18', 10),
        image: tokenImageEl.value || '',
        description: tokenDescriptionEl.value || '',
        abi: latestCompilation.abi,
        bytecode: latestCompilation.bytecode,
        compiledAt: latestCompilation.compiledAt
      };
      saveTokenMetadataToken(tokenMeta);
    });

    // Compile & Save (compile current source, then save metadata including ABI/bytecode)
    compileSaveBtn.addEventListener('click', async () => {
      compileStatus.textContent = 'Compiling...';
      const artifacts = await compileSourceAndProduceArtifacts();
      if (!artifacts) {
        compileStatus.textContent = 'Compilation failed; not saved';
        return;
      }
      const addr = predInput.value.trim() || manualAddressInput.value.trim();
      if (!addr) {
        compileStatus.textContent = 'No address provided/predicted; saved metadata will include compiled artifacts but user must provide address before add to wallet.';
      }
      const tokenMeta = {
        chainShort: chain.short,
        chainId: chain.chainId,
        chainName: chain.name,
        address: addr || null,
        symbol: tokenSymbolEl.value || 'EXO',
        decimals: parseInt(tokenDecimalsEl.value || '18', 10),
        image: tokenImageEl.value || '',
        description: tokenDescriptionEl.value || '',
        abi: artifacts.abi,
        bytecode: artifacts.bytecode,
        compiledAt: artifacts.compiledAt
      };
      saveTokenMetadataToken(tokenMeta);
      compileStatus.textContent = 'Compiled and saved metadata (ABI/bytecode included).';
    });

    // Verify on-chain
    verifyBtn.addEventListener('click', async () => {
      const addr = predInput.value.trim() || manualAddressInput.value.trim();
      if (!addr) {
        log('No address to verify');
        return;
      }
      compileStatus.textContent = 'Verifying on-chain...';
      // ensure compiled
      if (!latestCompilation) {
        compileStatus.textContent = 'Please compile the contract first';
        log('Compile required before verification');
        return;
      }
      const res = await verifyContractOnChain(chain, addr);
      compileStatus.textContent = res.ok ? 'Verification OK: ' + res.reason : 'Verification failed: ' + res.reason;
      log(`Verification for ${addr} on ${chain.short}: ${res.ok ? 'OK' : 'FAIL'} — ${res.reason}`);
      // Optionally, when verified we can save metadata automatically
      if (res.ok) {
        const tokenMeta = {
          chainShort: chain.short,
          chainId: chain.chainId,
          chainName: chain.name,
          address: addr,
          symbol: tokenSymbolEl.value || 'EXO',
          decimals: parseInt(tokenDecimalsEl.value || '18', 10),
          image: tokenImageEl.value || '',
          description: tokenDescriptionEl.value || '',
          abi: latestCompilation.abi,
          bytecode: latestCompilation.bytecode,
          compiledAt: latestCompilation.compiledAt,
          verifiedAt: new Date().toISOString()
        };
        saveTokenMetadataToken(tokenMeta);
      }
    });

    copyBtn.addEventListener('click', () => {
      const addr = predInput.value.trim();
      if (addr) {
        navigator.clipboard.writeText(addr);
        log(`Copied ${addr} for ${chain.short}`);
      }
    });
  }

  function pseudoPredict(name, symbol, chainId) {
    const hash = ethers.utils.keccak256(ethers.utils.toUtf8Bytes(`${name}:${symbol}:${chainId}`));
    const addr = '0x' + hash.slice(-40);
    try {
      return ethers.utils.getAddress(addr);
    } catch (e) {
      const fallback = ethers.utils.keccak256(ethers.utils.toUtf8Bytes(hash + chainId)).slice(-40);
      return '0x' + fallback;
    }
  }

  // add token to wallet and attempt chain switch
  async function addTokenToWallet(chain, tokenAddress) {
    if (!window.ethereum) {
      log('No wallet found for addTokenToWallet');
      statusDisplay.textContent = 'No wallet';
      return;
    }

    // attempt to switch chain
    const targetChainIdHex = ethers.utils.hexValue(chain.chainId);
    try {
      await window.ethereum.request({
        method: 'wallet_switchEthereumChain',
        params: [{ chainId: targetChainIdHex }]
      });
      log(`Requested wallet switch to chain ${chain.name} (${chain.chainId})`);
    } catch (switchErr) {
      log(`Chain switch failed or chain not added: ${switchErr?.message || switchErr}`);
    }

    const name = tokenNameEl.value || 'Exodia';
    const symbol = tokenSymbolEl.value || 'EXO';
    const decimals = parseInt(tokenDecimalsEl.value || '18', 10);
    const image = tokenImageEl.value || '';

    try {
      const added = await window.ethereum.request({
        method: 'wallet_watchAsset',
        params: {
          type: 'ERC20',
          options: {
            address: tokenAddress,
            symbol,
            decimals,
            image
          }
        }
      });
      if (added) {
        log(`Requested wallet to watch token ${symbol} on ${chain.short} at ${tokenAddress}`);
        statusDisplay.textContent = `Add requested: ${symbol} @ ${chain.short}`;
      } else {
        log(`wallet_watchAsset returned false for ${chain.short}`);
      }
    } catch (e) {
      log(`wallet_watchAsset failed: ${e.message || e}`);
      console.error(e);
    }
  }

  // Generate predictions for all chains
  async function generateAll() {
    log('Generating predictions for all chains...');
    perChainResults.innerHTML = '';
    for (const c of CHAINS) {
      // eslint-disable-next-line no-await-in-loop
      await generateForChain(c);
    }
    updateSupplySummary();
    log('Completed generation for all chains.');
  }

  // Bulk add to all chains
  async function addAll() {
    if (!window.ethereum) {
      log('No wallet to perform addAll');
      statusDisplay.textContent = 'No wallet';
      return;
    }
    if (!connectedAddress) {
      await connectWallet();
    }

    const name = tokenNameEl.value || 'Exodia';
    const sym = tokenSymbolEl.value || 'EXO';

    for (const c of CHAINS) {
      const el = document.getElementById(`pred-${c.short}`);
      const addr = el ? el.value.trim() : pseudoPredict(name, sym, c.chainId);
      if (addr) {
        // eslint-disable-next-line no-await-in-loop
        await addTokenToWallet(c, addr);
        saveTokenMetadataToken({
          chainShort: c.short,
          chainId: c.chainId,
          chainName: c.name,
          address: addr,
          symbol: sym,
          decimals: parseInt(tokenDecimalsEl.value || '18', 10),
          image: tokenImageEl.value || '',
          description: tokenDescriptionEl.value || '',
          abi: latestCompilation ? latestCompilation.abi : null,
          bytecode: latestCompilation ? latestCompilation.bytecode : null,
          compiledAt: latestCompilation ? latestCompilation.compiledAt : null
        });
      }
    }
    log('Requested add for all chains (user confirmations required).');
  }

  // Fill manual deployed address into per-chain fields
  function fillFromDeployed() {
    const addr = manualAddressInput.value.trim();
    if (!addr) {
      log('No manual address provided');
      return;
    }
    CHAINS.forEach(c => {
      const input = document.getElementById(`pred-${c.short}`);
      if (input) input.value = addr;
    });
    log('Filled manual address into per-chain fields');
  }

  // Download script
  function downloadScript() {
    const content = `/* exodia.js — downloaded copy */\n\n${exodiaJsAsText()}`;
    const blob = new Blob([content], { type: 'application/javascript' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'exodia.js';
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    log('Downloaded exodia.js');
  }

  function exodiaJsAsText() {
    return `/* exodia.js source placeholder — full source available in your host */`;
  }

  // --- Export & helper functions (already present) ---
  function collectMetadata() {
    const name = tokenNameEl.value || 'Exodia';
    const symbol = tokenSymbolEl.value || 'EXO';
    const decimals = parseInt(tokenDecimalsEl.value || '18', 10);
    const nominal = enforceSupplyRange();
    const raw = rawSupplyString();
    const image = tokenImageEl.value || '';
    const description = tokenDescriptionEl.value || '';
    const price = tokenPriceEl.value || '1';
    const rate = priceRateEl.value || '1';
    const owner = connectedAddress || (window.ethereum && window.ethereum.selectedAddress) || null;

    const perChain = CHAINS.map(c => {
      const addrInput = document.getElementById(`pred-${c.short}`);
      const predicted = addrInput ? addrInput.value.trim() : pseudoPredict(name, symbol, c.chainId);
      return {
        name: c.name,
        short: c.short,
        chainId: c.chainId,
        rpc: rpcOverrideInput.value.trim() || c.rpc,
        tokenAddress: predicted || null,
        owner: owner,
        nominalSupply: nominal.toString(),
        rawSupply: raw
      };
    });

    const meta = {
      token: { name, symbol, decimals, nominalSupply: nominal.toString(), rawSupply: raw, image, description, priceUSD: price, priceRate: rate },
      chains: perChain,
      generatedAt: new Date().toISOString()
    };
    return meta;
  }

  function download(filename, content, mime = 'application/json') {
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    log(`Exported ${filename}`);
  }

  document.getElementById('exportJsonBtn').addEventListener('click', () => {
    const meta = collectMetadata();
    download('exodia-metadata.json', JSON.stringify(meta, null, 2), 'application/json');
  });

  document.getElementById('exportXmlBtn').addEventListener('click', () => {
    const meta = collectMetadata();
    const xml = metadataToXml(meta);
    download('exodia-metadata.xml', xml, 'application/xml');
  });

  document.getElementById('exportCsvBtn').addEventListener('click', () => {
    const meta = collectMetadata();
    const csv = metadataToCsv(meta);
    download('exodia-metadata.csv', csv, 'text/csv');
  });

  function metadataToXml(meta) {
    let xml = `<?xml version="1.0" encoding="UTF-8"?>\n<ExodiaMetadata generatedAt="${meta.generatedAt}">\n`;
    xml += `  <Token>\n`;
    xml += `    <Name>${escapeXml(meta.token.name)}</Name>\n`;
    xml += `    <Symbol>${escapeXml(meta.token.symbol)}</Symbol>\n`;
    xml += `    <Decimals>${meta.token.decimals}</Decimals>\n`;
    xml += `    <NominalSupply>${meta.token.nominalSupply}</NominalSupply>\n`;
    xml += `    <RawSupply>${meta.token.rawSupply}</RawSupply>\n`;
    xml += `    <Image>${escapeXml(meta.token.image)}</Image>\n`;
    xml += `    <Description>${escapeXml(meta.token.description)}</Description>\n`;
    xml += `    <PriceUSD>${escapeXml(meta.token.priceUSD)}</PriceUSD>\n`;
    xml += `    <PriceRate>${escapeXml(meta.token.priceRate)}</PriceRate>\n`;
    xml += `  </Token>\n`;
    xml += `  <Chains>\n`;
    meta.chains.forEach(c => {
      xml += `    <Chain>\n`;
      xml += `      <Name>${escapeXml(c.name)}</Name>\n`;
      xml += `      <Short>${escapeXml(c.short)}</Short>\n`;
      xml += `      <ChainId>${c.chainId}</ChainId>\n`;
      xml += `      <RPC>${escapeXml(c.rpc)}</RPC>\n`;
      xml += `      <TokenAddress>${escapeXml(c.tokenAddress || '')}</TokenAddress>\n`;
      xml += `      <Owner>${escapeXml(c.owner || '')}</Owner>\n`;
      xml += `      <NominalSupply>${escapeXml(c.nominalSupply)}</NominalSupply>\n`;
      xml += `      <RawSupply>${escapeXml(c.rawSupply)}</RawSupply>\n`;
      xml += `    </Chain>\n`;
    });
    xml += `  </Chains>\n</ExodiaMetadata>\n`;
    return xml;
  }

  function metadataToCsv(meta) {
    const headers = ['chainName','short','chainId','rpc','tokenAddress','owner','nominalSupply','rawSupply','tokenName','symbol','decimals','priceUSD','priceRate'];
    const rows = meta.chains.map(c => {
      return [
        csvEscape(c.name),
        csvEscape(c.short),
        c.chainId,
        csvEscape(c.rpc),
        csvEscape(c.tokenAddress || ''),
        csvEscape(c.owner || ''),
        csvEscape(c.nominalSupply),
        csvEscape(c.rawSupply),
        csvEscape(meta.token.name),
        csvEscape(meta.token.symbol),
        meta.token.decimals,
        csvEscape(meta.token.priceUSD),
        csvEscape(meta.token.priceRate)
      ].join(',');
    });
    return headers.join(',') + '\n' + rows.join('\n');
  }

  function escapeXml(s) {
    if (!s && s !== 0) return '';
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
  }

  function csvEscape(s) {
    if (s === null || s === undefined) return '';
    const str = String(s);
    if (str.includes(',') || str.includes('"') || str.includes('\n')) {
      return `"${str.replace(/"/g, '""')}"`;
    }
    return str;
  }

  // --- Init handlers ---
  renderChainList();
  generateBtn.addEventListener('click', generateAll);
  compileBtn.addEventListener('click', async () => {
    compileStatus.textContent = 'Compile requested...';
    await compileSourceAndProduceArtifacts();
  });
  addAllBtn.addEventListener('click', async () => {
    if (!window.ethereum) {
      log('No wallet to perform addAll');
      statusDisplay.textContent = 'No wallet';
      return;
    }
    if (!connectedAddress) {
      await connectWallet();
    }
    await addAll();
  });
  fillFromDeployedBtn.addEventListener('click', fillFromDeployed);
  downloadScriptBtn.addEventListener('click', downloadScript);

  // Auto-connect if previously authorized
  if (window.ethereum && window.ethereum.selectedAddress) {
    connectWallet();
  }

  // Initial supply summary
  updateSupplySummary();

  // Ensure supply input is numeric (strip non-digits)
  tokenSupplyEl.addEventListener('input', (e) => {
    tokenSupplyEl.value = tokenSupplyEl.value.replace(/[^\d]/g, '');
    updateSupplySummary();
  });

  // Expose a small API for Bridge.html to call
  window.ExodiaBridgeAPI = {
    readSavedTokens,
    bridgeUrlTemplates: () => ({
      hop: 'https://app.hop.exchange/send?token={token}&sourceNetwork={source}&destinationNetwork={dest}',
      synapse: 'https://synapseprotocol.com/bridge?sendCurrency={token}&fromChain={sourceId}&toChain={destId}',
      cbridge: 'https://cbridge.celer.network/#/transfer?token={token}&sourceChain={sourceId}&targetChain={destId}',
      connext: 'https://bridge.connext.network/',
      multichain: 'https://multichain.org/#/router'
    }),
    buildDexUrls: (chainId, tokenAddress) => ({
      primary: `https://app.1inch.io/#/${chainId}/swap/ETH/${tokenAddress}`,
      uniswap: `https://app.uniswap.org/#/swap?outputCurrency=${tokenAddress}`,
      pancakeswap: `https://pancakeswap.finance/swap?outputCurrency=${tokenAddress}`,
      quickswap: `https://quickswap.exchange/#/swap?outputCurrency=${tokenAddress}`,
      traderjoe: `https://traderjoexyz.com/trade?outputCurrency=${tokenAddress}`
    }),
    CHAINS
  };

})();