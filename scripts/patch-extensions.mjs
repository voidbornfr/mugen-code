import fs from 'fs'

let c = fs.readFileSync('src/components/ide/ExtensionsPanel.tsx', 'utf8')

const oldStr = `        })}
        {enabledThemes > 0 && (
          <p className="ext-hint">Extension themes apply through Appearance → Custom, so your colors stay consistent in chat and IDE mode.</p>
        )}
      </div>
    </div>
  )
}`

const newStr = `        })}
        {enabledThemes > 0 && (
          <p className="ext-hint">Extension themes apply through Appearance → Custom, so your colors stay consistent in chat and IDE mode.</p>
        )}
        {/* VS Code Prebuilt Extensions Section */}
        {(!loading || extensions.length > 0) && (
          <div className="ext-prebuilt-section">
            <div className="ext-section-title">VS Code Prebuilt Extensions</div>
            <p className="ext-hint">Popular extensions pre-configured for MUGEN IDE mode</p>
            <div className="prebuilt-extensions-grid">
              {PREBUILT_EXTENSIONS.map((ext) => (
                <div key={ext.id} className="prebuilt-extension-card">
                  <div className="prebuilt-extension-icon">
                    <Package size={24} strokeWidth={1.5} />
                  </div>
                  <div className="prebuilt-extension-details">
                    <span className="prebuilt-extension-name">{ext.displayName}</span>
                    <span className="prebuilt-extension-version">{ext.version}</span>
                    <span className="prebuilt-extension-publisher">{ext.publisher}</span>
                  </div>
                  <div className="prebuilt-extension-description">{ext.description}</div>
                  <button
                    type="button"
                    className="btn btn-ghost btn-xs prebuilt-install-btn"
                    onClick={() => installPrebuiltExtension(ext.id)}
                    disabled={installedPrebuiltIds.has(ext.id)}
                    title="Install extension"
                  >
                    {installedPrebuiltIds.has(ext.id) ? <Check size={11} /> : 'Install'}
                  </button>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
    </div>
  )
}`

if (!c.includes(oldStr)) {
  console.error('Could not find old string')
  process.exit(1)
}

c = c.replace(oldStr, newStr)
fs.writeFileSync('src/components/ide/ExtensionsPanel.tsx', c)
console.log('Done')
