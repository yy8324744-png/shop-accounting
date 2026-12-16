/* 星拓會計系統 藍牙列印橋接：由 Android App 注入，網頁版也可載入使用 */
(function(){
  if(window.__xingtuoPrint) return; window.__xingtuoPrint=true;
  var connected=false, printerName='';
  window.__bleEvent=function(type,msg){
    msg=msg||'';
    if(type==='connected'){ connected=true; printerName=msg; setBtn('🖨 已連接 '+(msg||'印表機')+'｜點我列印'); }
    else if(type==='disconnected'){ connected=false; setBtn('🖨 連接藍牙印表機'); }
    else if(type==='status'){ setBtn('🖨 '+msg); }
    else if(type==='error'){ connected=false; setBtn('🖨 連接藍牙印表機'); alert('印表機：'+msg); }
  };
  var btn=document.createElement('button');
  btn.textContent='🖨 連接藍牙印表機';
  btn.style.cssText='position:fixed;right:14px;bottom:14px;z-index:99999;background:#0d9488;color:#fff;'
    +'border:0;border-radius:999px;padding:12px 18px;font-size:15px;font-weight:700;'
    +'box-shadow:0 4px 14px rgba(0,0,0,.25);cursor:pointer';
  function setBtn(t){ btn.textContent=t; }
  btn.onclick=function(){
    if(!window.AndroidPrinter){ alert('請用星拓會計 App 開啟，才能連接藍牙印表機'); return; }
    if(!connected){ setBtn('🖨 搜尋中…'); window.AndroidPrinter.connect(); }
    else printPage();
  };
  document.body.appendChild(btn);

  function pageLines(){
    var title=(document.title||'星拓會計系統').split('｜')[0];
    var now=new Date();
    var lines=[title, now.getFullYear()+'-'+String(now.getMonth()+1).padStart(2,'0')+'-'
      +String(now.getDate()).padStart(2,'0')+' '+String(now.getHours()).padStart(2,'0')
      +':'+String(now.getMinutes()).padStart(2,'0'), '--------------------------------'];
    var text=(document.body.innerText||'').split('\n')
      .map(function(s){return s.trim();})
      .filter(function(s){return s && s.indexOf('連接藍牙印表機')<0 && s.indexOf('已連接')<0;});
    return lines.concat(text.slice(0,120));
  }

  function printPage(){
    var lines=pageLines();
    var W=384, lineH=30, pad=10;
    var canvas=document.createElement('canvas');
    canvas.width=W; canvas.height=pad*2+lines.length*lineH+40;
    var ctx=canvas.getContext('2d');
    ctx.fillStyle='#fff'; ctx.fillRect(0,0,canvas.width,canvas.height);
    ctx.fillStyle='#000'; ctx.textBaseline='top';
    lines.forEach(function(line,i){
      ctx.font=(i===0?'bold 30px':'24px')+' sans-serif';
      var t=line;
      while(ctx.measureText(t).width>W-pad*2 && t.length>1) t=t.slice(0,-1);
      ctx.fillText(t, i===0?(W-ctx.measureText(t).width)/2:pad, pad+i*lineH);
    });
    ctx.font='22px sans-serif';
    var foot='星拓會計系統';
    ctx.fillText(foot,(W-ctx.measureText(foot).width)/2,pad+lines.length*lineH+8);
    var bytes=canvasToEscPos(canvas);
    var bin='';
    for(var i=0;i<bytes.length;i+=8192){
      bin+=String.fromCharCode.apply(null, bytes.subarray(i,Math.min(i+8192,bytes.length)));
    }
    var ok=window.AndroidPrinter.printBase64(btoa(bin));
    if(!ok) alert('列印送出失敗，請確認印表機已連接');
  }

  function canvasToEscPos(canvas){
    var W=canvas.width,H=canvas.height,bytesPerRow=Math.ceil(W/8);
    var img=canvas.getContext('2d').getImageData(0,0,W,H).data;
    var out=[0x1B,0x40];
    var BAND=128;
    for(var y0=0;y0<H;y0+=BAND){
      var bandH=Math.min(BAND,H-y0);
      out.push(0x1D,0x76,0x30,0x00,bytesPerRow&0xFF,(bytesPerRow>>8)&0xFF,bandH&0xFF,(bandH>>8)&0xFF);
      for(var y=y0;y<y0+bandH;y++){
        for(var bx=0;bx<bytesPerRow;bx++){
          var byte=0;
          for(var bit=0;bit<8;bit++){
            var x=bx*8+bit;
            if(x<W){
              var i=(y*W+x)*4;
              var dark=(img[i]+img[i+1]+img[i+2])/3<160 && img[i+3]>40;
              if(dark) byte|=(0x80>>bit);
            }
          }
          out.push(byte);
        }
      }
    }
    out.push(0x1B,0x64,0x04);
    return new Uint8Array(out);
  }
})();
