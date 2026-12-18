export function Brand() {
  return (
    <div className="brand">
      <svg width="38" height="38" viewBox="0 0 40 40" fill="none" aria-hidden="true">
        <rect width="40" height="40" rx="13" fill="#146657" />
        <path
          stroke="#c1f9d6"
          strokeWidth="3.4"
          strokeLinecap="round"
          d="M8 18v5m6-11v16m6-20v24m6-17v10m6-8v5"
        />
      </svg>
      EAR <span>Desktop</span>
    </div>
  )
}

export function Wave() {
  return (
    <svg className="wave" aria-hidden="true" viewBox="0 0 480 220" fill="none">
      {Array.from({ length: 81 }, (_, i) => {
        const t = i / 80
        const shape =
          Math.exp(-((t - 0.35) ** 2) / 0.013) + 0.64 * Math.exp(-((t - 0.69) ** 2) / 0.018)
        const h = 2 + shape * (41 + 31 * Math.sin(i * 7) ** 2 + 18 * Math.cos(i * 13) ** 2)
        return (
          <path
            key={i}
            d={`M${i * 6} ${110 - h}V${110 + h}`}
            stroke={i === 38 ? '#e3fa9c' : 'currentColor'}
            strokeWidth="3"
            strokeLinecap="round"
            opacity={i > 38 ? 0.58 : 1}
          />
        )
      })}
      <path d="M228 6V214" stroke="#e3fa9c" />
      <circle cx="228" cy="6" r="4" fill="#e3fa9c" />
    </svg>
  )
}

export function Warning() {
  return (
    <aside>
      <svg
        width="18"
        height="18"
        viewBox="0 0 20 20"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        aria-hidden="true"
      >
        <path d="M10 2 19 18H1Z" strokeLinejoin="round" />
        <path d="M10 7v5m0 1.5V15" />
      </svg>
      <div>
        <strong>仅限合成样本</strong>
        <br />
        请使用测试账号，禁止导入或上传真实录音及个人信息。
      </div>
    </aside>
  )
}
