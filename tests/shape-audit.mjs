import assert from 'node:assert/strict'

/** Test the mounted path against circular-corner geometry, not another path generator. */
export async function auditMenuPaint(evaluate, selector, expectedRadius) {
  await evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))')
  const result = await evaluate(`(() => {
    const element=document.querySelector(${JSON.stringify(selector)}),svg=element.querySelector(':scope > .surface-paint'),path=svg.querySelector('.surface-paint-fill'),rect=element.getBoundingClientRect(),style=getComputedStyle(element);
    const w=svg.viewBox.baseVal.width,h=svg.viewBox.baseVal.height,r=Number(svg.dataset.cornerRadius); let mismatches=0;
    for(let x=.5;x<Math.min(r+2,w/2);x+=2)for(let y=.5;y<Math.min(r+2,h/2);y+=2)for(const [px,py] of [[x,y],[w-x,y],[x,h-y],[w-x,h-y]]){const cx=Math.max(r,Math.min(w-r,px)),cy=Math.max(r,Math.min(h-r,py));if(path.isPointInFill(new DOMPoint(px,py))!==((px-cx)**2+(py-cy)**2<=r*r))mismatches++}
    return {r,geometry:svg.dataset.geometry,mismatches,count:element.querySelectorAll(':scope > .surface-paint').length,legacy:element.querySelectorAll('.surface-fill,.surface-outline').length,background:style.backgroundColor,shadow:style.boxShadow,widthError:Math.abs(rect.width-w),heightError:Math.abs(rect.height-h)};
  })()`)
  assert.equal(result.r, expectedRadius, `menu must retain capsule radius: ${selector}`)
  assert.equal(result.geometry, 'circular-arc')
  assert.equal(result.mismatches, 0, `menu corners must use the capsule's circular arcs: ${selector}`)
  assert.equal(result.count, 1); assert.equal(result.legacy, 0)
  assert.equal(result.background, 'rgba(0, 0, 0, 0)'); assert.equal(result.shadow, 'none')
  assert.ok(result.widthError < .03 && result.heightError < .03, `paint bounds must match menu bounds: ${JSON.stringify(result)}`)
  return result
}

export async function auditShapes({ evaluate, click, fill, wait, cdp }) {
  const measurements = []
  const single = () => evaluate(`(() => {
    const composer=document.querySelector('.composer'),svg=composer.querySelector('.capsule-shape svg'),box=svg.getBoundingClientRect(),r=box.height/2;
    const buttons=['.composer-tools-button','.send-button'].map(selector=>{const el=composer.querySelector(selector),rect=el.getBoundingClientRect();return {width:rect.width,height:rect.height,cx:rect.x+rect.width/2,cy:rect.y+rect.height/2,corner:getComputedStyle(el).cornerShape,transform:getComputedStyle(el).transform}});
    const paint=['.composer','.user-message'].map(selector=>{const el=document.querySelector(selector),style=getComputedStyle(el);return {background:style.backgroundColor,shadow:style.boxShadow,fillCount:el.querySelectorAll('.capsule-shape-fill').length,strokeCount:el.querySelectorAll('.capsule-shape-stroke').length,paintCount:el.querySelectorAll(':scope > .capsule-shape').length}});
    return {r,width:box.width,height:box.height,left:box.x+r,right:box.right-r,cy:box.y+r,buttons,paint};
  })()`)
  for (const width of [1280, 800, 390]) {
    await cdp('Emulation.setDeviceMetricsOverride', { width, height: 800, deviceScaleFactor: 1, mobile: width < 800 })
    for (const theme of ['light', 'dark']) {
      await cdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: theme }] })
      await wait(`document.documentElement.dataset.theme === '${theme}'`)
      await fill('#message-input', '')
      await wait('!document.querySelector(".composer.multiline")')
      const geometry = await single()
      for (const [index, button] of geometry.buttons.entries()) {
        assert.ok(Math.abs(button.width-button.height)<.02)
        assert.ok(Math.abs(button.cx-(index?geometry.right:geometry.left))<.03)
        assert.ok(Math.abs(button.cy-geometry.cy)<.03)
        assert.equal(button.corner,'superellipse(1)'); assert.equal(button.transform,'none')
      }
      for(const paint of geometry.paint){assert.equal(paint.background,'rgba(0, 0, 0, 0)');assert.equal(paint.shadow,'none');assert.equal(paint.fillCount,1);assert.equal(paint.paintCount,1)}
      assert.deepEqual(geometry.paint.map(paint=>paint.strokeCount),[1,0])
      await fill('#message-input','第一行\n第二行\n第三行')
      await wait('document.querySelector(".composer.multiline")')
      const multiline=await evaluate(`(() => {const element=document.querySelector('.composer'),svg=element.querySelector('.capsule-shape svg'),fill=svg.querySelector('.capsule-shape-fill'),stroke=svg.querySelector('.capsule-shape-stroke'),outer=fill.getBBox(),inner=stroke.getBBox(),matrix=stroke.transform.baseVal.consolidate().matrix;return {r:Number(svg.dataset.cornerRadius),geometry:svg.dataset.geometry,cssRadius:parseFloat(getComputedStyle(element).borderTopLeftRadius),dx:outer.x+outer.width/2-(inner.x+inner.width/2+matrix.e),dy:outer.y+outer.height/2-(inner.y+inner.height/2+matrix.f),background:getComputedStyle(element).backgroundColor,shadow:getComputedStyle(element).boxShadow,path:fill.getAttribute('d')};})()`)
      assert.equal(multiline.r,geometry.r,'multiline R must equal the single-line capsule R')
      assert.equal(multiline.cssRadius,geometry.r)
      assert.equal(multiline.geometry,'circular-arc');assert.ok(!/[CcQq]/.test(multiline.path))
      assert.ok(Math.abs(multiline.dx)<.03 && Math.abs(multiline.dy)<.03)
      assert.equal(multiline.background,'rgba(0, 0, 0, 0)');assert.equal(multiline.shadow,'none')
      const menus=[]
      for(const [trigger,selector] of [['.composer-model','.model-panel'],['.composer-tools-button','.composer-panel:not(.model-panel)']]){
        await click(trigger);await wait(`document.querySelector('${selector} .surface-paint')`)
        menus.push(await auditMenuPaint(evaluate,selector,geometry.r))
        await click(trigger);await wait(`!document.querySelector('${selector}')`)
      }
      measurements.push({width,theme,singleRadius:geometry.r,multilineRadius:multiline.r,menuRadii:menus.map(menu=>menu.r),centerError:Math.max(...geometry.buttons.flatMap((button,index)=>[Math.abs(button.cx-(index?geometry.right:geometry.left)),Math.abs(button.cy-geometry.cy)]))})
    }
  }
  await cdp('Emulation.setDeviceMetricsOverride',{width:1280,height:800,deviceScaleFactor:1,mobile:false})
  await cdp('Emulation.setEmulatedMedia',{features:[{name:'prefers-color-scheme',value:'light'}]})
  await wait('document.querySelector(".history-shape").dataset.cornerRadius === "25" && document.querySelector(".history-shape").dataset.openProgress === "0"')
  await fill('#message-input','')
  const frames=()=>evaluate(`new Promise(resolve=>{const samples=[];let count=0;const read=()=>{
    const element=document.querySelector('.history-surface'),svg=element.querySelector('svg'),style=getComputedStyle(element),rect=element.getBoundingClientRect(),content=element.querySelector('.history-content');
    const fill=svg.querySelector('.history-shape-fill'),stroke=svg.querySelector('.history-shape-stroke'),outer=fill.getBBox(),inner=stroke.getBBox(),d=fill.getAttribute('d'),clip=content?.style.clipPath||'';
    const clipBody=content?clip.slice(clip.indexOf('"')+1,clip.lastIndexOf('"')):d,tokens=path=>path.match(/[a-z]|[-+]?(?:\\d*\\.\\d+|\\d+\\.?\\d*)(?:e[-+]?\\d+)?/gi)||[],painted=tokens(d),clipped=tokens(clipBody);
    const clipMatches=painted.length===clipped.length&&painted.every((value,index)=>Number.isFinite(Number(value))&&Number.isFinite(Number(clipped[index]))?Math.abs(Number(value)-Number(clipped[index]))<.002:value===clipped[index]);
    samples.push({r:Number(svg.dataset.cornerRadius),geometry:svg.dataset.geometry,cssR:parseFloat(style.borderTopLeftRadius),widthError:Math.abs(rect.width-svg.viewBox.baseVal.width),heightError:Math.abs(rect.height-svg.viewBox.baseVal.height),dx:outer.x+outer.width/2-(inner.x+inner.width/2+1),dy:outer.y+outer.height/2-(inner.y+inner.height/2+1),clipMatches,contentTransform:content?getComputedStyle(content).transform:'none',paintCount:element.querySelectorAll('svg.history-shape').length,background:style.backgroundColor,shadow:style.boxShadow});
    if(++count===36)resolve(samples);else requestAnimationFrame(read);
  };requestAnimationFrame(read);})`)
  const check=samples=>{for(const sample of samples){
    assert.equal(sample.r,25,'history animation must never enlarge R beyond the capsule radius')
    assert.equal(sample.geometry,'circular-arc');assert.equal(sample.cssR,25)
    assert.ok(sample.widthError<.03&&sample.heightError<.03)
    assert.ok(Math.abs(sample.dx)<.03&&Math.abs(sample.dy)<.03)
    assert.equal(sample.clipMatches,true);assert.equal(sample.contentTransform,'none');assert.equal(sample.paintCount,1)
    assert.equal(sample.background,'rgba(0, 0, 0, 0)');assert.equal(sample.shadow,'none')
  }}
  await click('.history-trigger');const opening=await frames();check(opening)
  await click('.history-trigger');const closing=await frames();check(closing)
  await click('.history-trigger');await new Promise(resolve=>setTimeout(resolve,75));await click('.history-trigger');await new Promise(resolve=>setTimeout(resolve,60));await click('.history-trigger')
  const reversed=await frames();check(reversed)
  await click('.history-trigger');await wait('Math.abs(document.querySelector(".history-surface").getBoundingClientRect().width-50)<.03')
  console.log('SHAPE_AUDIT',JSON.stringify({measurements,animationFrames:opening.length+closing.length+reversed.length,animationRadius:25,maxAnimationCenterError:Math.max(...[...opening,...closing,...reversed].flatMap(frame=>[Math.abs(frame.dx),Math.abs(frame.dy)]))}))
}
