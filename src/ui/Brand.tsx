export function Brand() {
  return (
    <div className="brand">
      <svg width="38" height="38" viewBox="0 0 40 40" fill="none" aria-hidden="true">
        <rect width="40" height="40" rx="12" fill="#0d7962" />
        <path
          stroke="#f1fffb"
          strokeWidth="3.2"
          strokeLinecap="round"
          d="M8 17v6m6-11v16m6-21v26m6-19v12m6-9v6"
        />
      </svg>
      <b>
        EAR <span>Desktop</span>
      </b>
    </div>
  )
}

export function Wave() {
  return (
    <svg className="wave" aria-hidden="true" viewBox="0 0 520 200" fill="none">
      {Array.from({ length: 104 }, (_, i) => {
        const x = 2.5 + i * 5,
          t = i / 103
        const shape =
          Math.exp(-((t - 0.34) ** 2) / 0.009) +
          0.62 * Math.exp(-((t - 0.66) ** 2) / 0.018) +
          0.15 * Math.exp(-((t - 0.13) ** 2) / 0.002)
        const h = 1.5 + shape * (36 + 34 * Math.sin(i * 7) ** 2 + 20 * Math.cos(i * 13) ** 2)
        return (
          <path
            key={i}
            d={`M${x} ${100 - h}v${2 * h}`}
            stroke="currentColor"
            strokeWidth="2.8"
            strokeLinecap="round"
            opacity={0.42 + 0.55 * Math.sin(Math.PI * t)}
          />
        )
      })}
    </svg>
  )
}

export function Warning() {
  return (
    <aside className="beta-warning">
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
        <strong>内测版</strong> 仅使用测试账号和合成样本，请勿导入或上传真实录音及个人信息。
      </div>
    </aside>
  )
}
