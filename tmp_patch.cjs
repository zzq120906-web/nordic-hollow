const fs=require("fs");const p="src/sdf.js";let s=fs.readFileSync(p,"utf8");
s=s.replace("float alpha = smoothstep(0.004, 0.26, depN + 0.10 * (tn_fbm(vWPos.xz * 1.3) - 0.5))",
            "float alpha = smoothstep(0.005, 0.11, depN + 0.06 * (tn_fbm(vWPos.xz * 1.3) - 0.5))");
fs.writeFileSync(p,s);console.log("ok",/0\.005, 0\.11/.test(s));
