import React from "react";

/** Self-contained artwork shared by the web workspace and its public preview. */
export function WorkspaceLandscape() {
  const id = React.useId();
  return (
    <svg
      viewBox="0 0 600 224"
      preserveAspectRatio="xMidYMid slice"
      className="workspace-landscape"
      aria-hidden="true"
    >
      <defs>
        <linearGradient id={id + "sky"} x2="0" y2="1">
          <stop stopColor="#a9bcfa" />
          <stop offset=".4" stopColor="#d7d4ff" />
          <stop offset=".72" stopColor="#ffdfd0" />
          <stop offset="1" stopColor="#e4ddfd" />
        </linearGradient>
        <radialGradient id={id + "glow"}>
          <stop stopColor="#fff4db" />
          <stop offset="1" stopColor="#ffe5da" stopOpacity="0" />
        </radialGradient>
        <linearGradient id={id + "ridge"} x2="1" y2=".15">
          <stop stopColor="#6966c4" />
          <stop offset=".58" stopColor="#a39de9" />
          <stop offset="1" stopColor="#8179d8" />
        </linearGradient>
        <linearGradient id={id + "mist"} x2="0.2" y2="1">
          <stop stopColor="#7377d8" />
          <stop offset="1" stopColor="#ada2f3" />
        </linearGradient>
        <path
          id={id + "pine"}
          d="M0 0l-2 6 1-.4-3 6 2-.5-4 7 3-.8-5 7.8 4-1.1-6 8.5 9-1.5v5h2v-5l9 1.5L4 24l4 1.1-5-7.8 3 .8-4-7 2 .5-3-6 1 .4Z"
        />
      </defs>
      <path fill={"url(#" + id + "sky)"} d="M0 0h600v224H0z" />
      <ellipse fill={"url(#" + id + "glow)"} cx="397" cy="121" rx="235" ry="148" />
      <circle cx="395" cy="102" r="34" fill="#fff9e7" />
      <g fill="#fff" opacity=".46">
        <path d="M0 79q28-5 46-3 8-6 19-5 19-19 47-5 18-6 29 3 19-2 36 4l63 3-163 3Z" />
        <path d="M310 54l53-4q17-10 29-6 11-7 23-.5l33 3 52 1-86 4Z" />
        <path d="M436 83l50-5q13-9 33-6 23-16 46-4l35 1v10Z" />
      </g>
      <g fill="none" stroke="#6965a5" strokeLinecap="round" strokeWidth="2">
        <path d="M286 78q6-1 11 4 1-6 9-8M257 67q6-1 10 3 2-5 7-6M321 59q4-1 7 2 1-4 5-5" />
      </g>
      <path
        fill="#bbbbf5"
        d="M0 130l67-24 31 4 43-10 54 11 33-8 8 3 26-3 30 10 18 2 15 7 38-5 35 7 67-17 47 3 38-19 50 1v132H0Z"
      />
      <path
        fill="#a7a4ea"
        d="M0 100l60-13 16 6 2-2 28 7 34 15 26 4 22 7 21-5 32 6 10-4 42 5 14 6 55 9 96-16 142-36v135H0Z"
      />
      <path
        fill={"url(#" + id + "ridge)"}
        d="M0 107l59 16 36 6 24-5 48 7 20 8 34-4 40 11 48 7 15-4 30 2 48-21 22 2 36-16 18-4 12-7 23 2 34-15 17-4 36-17v153H0Z"
      />
      <path
        fill={"url(#" + id + "mist)"}
        d="M0 125l48 9 19 10 21 1 17 6 52 1 61 23 45 2 57-9 50-15 27-4 18-4 22 3 39-16 27 1 34-12 24-2 39-16v121H0Z"
      />
      <path
        fill="#665fc2"
        d="M0 130l24 4 40 11 64 23 45 2 22 9 16 1 61 11 71-3 33-10 31-4 14-6 28-2 47-16 46-1 58-19v94H0Z"
      />
      <g fill="#4946a1">
        <path d="M0 145q74 11 138 42t178 32q82-13 145-27t139-41v73H0Z" />
        {Array.from({ length: 92 }, (_, i) => {
          const x = (i * 149) % 600;
          const edge = Math.abs(x - 300) / 300;
          const height = 6 + Math.pow(edge, 3) * (8 + ((i * 41) % 49));
          const y = 226 - 71 * Math.pow(edge, 1.6);
          return (
            <use
              key={i}
              href={"#" + id + "pine"}
              transform={"translate(" + x + " " + (y - height) + ") scale(" + height / 32 + ")"}
            />
          );
        })}
      </g>
      <path d="M0 222h600v2H0z" fill="#4946a1" />
      <path fill="#353481" d="M0 178q79 11 177 46H0ZM600 173q-66 32-178 51h178Z" />
    </svg>
  );
}
