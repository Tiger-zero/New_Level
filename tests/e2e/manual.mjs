// A synthetic structural and input regression fixture, not technical installation advice.
import { createHash } from 'node:crypto'
import { deflateSync } from 'node:zlib'

function uuid(seed) {
  const hex = createHash('sha256').update(seed).digest('hex')
  return [hex.slice(0, 8), hex.slice(8, 12), '4' + hex.slice(13, 16),
    'a' + hex.slice(17, 20), hex.slice(20, 32)].join('-')
}

function crc32(data) {
  let value = 0xffffffff
  for (const byte of data) {
    value ^= byte
    for (let i = 0; i < 8; i++) value = (value >>> 1) ^ ((value & 1) ? 0xedb88320 : 0)
  }
  return (value ^ 0xffffffff) >>> 0
}

function chunk(name, data) {
  const header = Buffer.alloc(8), checksum = Buffer.alloc(4)
  header.writeUInt32BE(data.length)
  header.write(name, 4, 'ascii')
  checksum.writeUInt32BE(crc32(Buffer.concat([header.subarray(4), data])))
  return Buffer.concat([header, data, checksum])
}

// Distinct opaque RGB diagrams, generated locally; no dependency on a remote image service.
export function diagram(i) {
  const w = 640, h = 272, row = w * 3 + 1
  const scan = Buffer.alloc(row * h), header = Buffer.alloc(13)
  const edge = [56,81,89], ink = [37,124,122], steel = [207,223,224]
  const shift = i % 7
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const offset = y * row + 1 + x * 3
      const grid = (x % 20 === 0 || y % 20 === 0)
      const inside = (l,t,r,b) => x>=l && x<=r && y>=t && y<=b
      const frame = (l,t,r,b) => inside(l,t,r,b) && !inside(l+2,t+2,r-2,b-2)
      let color = grid ? [224,232,232] : [244,248,247]
      if (inside(81,62,549,204)) color = steel
      if (inside(86,67,544,199)) color = [235,241,240]
      if (frame(81,62,549,204) || frame(97,78,426,188) || frame(443,78,532,188)) color = edge
      if (inside(453,96,521,121) && (x+shift)%7<2) color = edge
      if (inside(454,149,520,167)) color = ink
      if (frame(92,204,131,218) || frame(493,204,532,218)) color = edge
      for (const cx of [181,343]) {
        const dx=x-cx,dy=y-133,r=Math.hypot(dx,dy)
        const theta=Math.atan2(dy,dx)+r/110+i/25
        if ((r>=45 && r<=47) || (r>=39 && r<=40)) color=edge
        else if (r>=9 && r<39 && Math.cos(theta*6)>.08) color=[142,179,178]
        else if (r<9) color=ink
      }
      // Dimension line and reference marks identify this as a drawing.
      if (y===39 && x>81 && x<550 || (x===81 || x===549) && y>34 && y<55) color=ink
      if (x>565 && x<591 && y===133+i || x===590 && y>104 && y<=133+i) color=ink
      scan[offset]=color[0]; scan[offset+1]=color[1];scan[offset+2]=color[2]
    }
  }
  header.writeUInt32BE(w); header.writeUInt32BE(h, 4)
  header[8] = 8; header[9] = 2
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header),
    chunk('IDAT', deflateSync(scan)), chunk('IEND', Buffer.alloc(0))])
}

export async function createManual(seed, upload) {
  let count = 0
  const attrs = (more = {}) => ({ id: uuid(seed + '/' + ++count), ...more })
  const text = value => [{ type: 'text', text: value }]
  const p = value => ({ type: 'paragraph', attrs: attrs(), content: text(value) })
  const doc = {type: 'doc', content: []}
  const headings = [], images = []
  const chapters = ['开箱与清点','电控盒安装','风机组件','箱体与面板','过滤组件','排水组件','送回风接口','装配复核','资料归档','维护记录']
  const sections = ['','部件标识','外观记录','定位复核','装配照片','图纸对照','配套清单','尺寸记录','交接记录','本章小结']
  const notes = [
    '记录机组铭牌、包装编号和收货日期。把零件清单与实物照片并排核对，在同一份记录里保留正面、侧面和局部细节。缺件或标识不清的项目另行登记，方便下次开箱时复核。',
    '每张配图对应一个观察位置。先写出图中可识别的部件名称，再注明观察方向和照片编号。记录应保留原始描述，复核人员可以从章节目录直接回到这一段，对照图表补充说明。',
    '按清单逐项登记外观、数量和归档位置。图文资料按本次装配的先后排列，后续更新保留版本记录。需要回看的项目可复制段落定位链接，检查人员据此查阅原图和相邻说明。'
  ]
  for (let i = 0; i < 100; i++) {
    const chapter=chapters[Math.floor(i/10)], section=sections[i%10]
    const title = i === 10 ? '电控盒安装' : i === 11 ? '接线记录' : i === 99 ? '附录' :
      (i % 10 === 0 ? '第' + (i / 10 + 1) + '章　' + chapter : chapter + ' · ' + section)
    const heading = {type:'heading', attrs:attrs({level: i % 10 === 0 ? 2 : 3}), content:text(title)}
    headings.push({id:heading.attrs.id,title})
    doc.content.push(heading)
    for (let n = 0; n < 3; n++) {
      const prefix = i===0 && n===0 ? '本手册是合成验收样本。' : ''
      doc.content.push(p(prefix + notes[(n+i)%3] + notes[(n+i+1)%3] + notes[(n+i+2)%3]))
    }
    if (i < 30) {
      const png = diagram(i)
      const asset = await upload(png, '配图-' + (i+1) + '.png')
      const image = {type:'image', attrs:attrs({src:'/api/assets/' + asset.id, assetId:asset.id, alt:'配图 ' + (i+1)})}
      images.push({id:image.attrs.id,assetId:asset.id,hash:createHash('sha256').update(png).digest('hex'),bytes:png.length})
      doc.content.splice(doc.content.length - 2, 0, image)
    }
    if (i === 11) {
      const cells = ['图号', '配图十二', '记录人', '合成样本'].map(label =>
        ({type:'tableCell',attrs:attrs(),content:[p(label)]}))
      doc.content.push({type:'table',attrs:attrs(),content:[0,2].map(offset =>
        ({type:'tableRow',attrs:attrs(),content:cells.slice(offset,offset+2)}))})
    }
  }
  const han = value => (value.match(/\p{Script=Han}/gu) || []).length
  const countText = node => node.text ? han(node.text) :
    (node.content || []).reduce((sum, child) => sum + countText(child), 0)
  const paragraphs = doc.content.filter(node => node.type === 'paragraph')
  // Preserve complete sentences even at the exact target character count.
  for (const paragraph of paragraphs) {
    const text=paragraph.content[0].text
    paragraph.content[0].text=text.split('。').slice(0,4).join('。')+'。'
  }
  const extra=[
    '对照配图确认每个编号所指的实物位置，并在记录末尾写明对应的照片名称，便于下一轮复核时快速找到同一视角。',
    '如果部件外观与记录存在差异，应将本次观察单独列出，并在文档历史中保留先前的图像和文字资料。',
    '复核前先查看相邻章节的资料编号。照片采用统一的观察方向，材料交接时可据此确认图文对应关系。',
    '补充记录需关联原清单编号与本章配图。','记录归档。','见附图。','待核。','注。']
  let remaining=50_000-countText(doc)
  if(remaining<0) throw Error('Base fixture exceeds target size')
  for(let i=0;remaining;i++) {
    const variant=(i+Math.floor(i/(paragraphs.length-1)))%3
    const text=extra.slice(variant).find(line=>han(line)<=remaining)
    paragraphs[1+i%(paragraphs.length-1)].content[0].text+=text
    remaining-=han(text)
  }
  const characters = countText(doc)
  return { doc, headings, images, characters }
}
