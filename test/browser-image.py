from pathlib import Path
import base64,hashlib,json,re,struct,zlib
root=Path(__file__).resolve().parent
module=(root/'browser-driver/fixture-image.mjs').read_text(encoding='utf-8')
fixture=json.loads(re.search(r'Object\.freeze\((.*)\);',module)[1])
data=(root/'fixtures/browser-checker.png').read_bytes()
assert base64.b64decode(fixture['base64'])==data
assert hashlib.sha256(data).hexdigest()==fixture['sha256']
assert data[:8]==b'\x89PNG\r\n\x1a\n'
offset=8;chunks=[];compressed=b'';dimensions=None
while offset<len(data):
    length=struct.unpack('>I',data[offset:offset+4])[0]
    kind=data[offset+4:offset+8];body=data[offset+8:offset+8+length]
    stored=struct.unpack('>I',data[offset+8+length:offset+12+length])[0]
    assert stored==zlib.crc32(kind+body)&0xffffffff
    if kind==b'IHDR':dimensions=struct.unpack('>IIBBBBB',body)
    if kind==b'IDAT':compressed+=body
    chunks.append(kind.decode());offset+=12+length
assert offset==len(data) and chunks==['IHDR','IDAT','IEND']
assert dimensions==(32,32,8,6,0,0,0)
assert fixture['width']==fixture['height']==32
raw=zlib.decompress(compressed);assert len(raw)==32*(1+32*4)
colors=set()
for y in range(32):
    row=raw[y*129:(y+1)*129];assert row[0]==0
    for x in range(32):colors.add(tuple(row[1+x*4:5+x*4]))
assert colors=={(37,99,235,255),(249,115,22,255)}
print(json.dumps({'valid_crc':chunks,'dimensions':[32,32],'opaque_colors':sorted(colors),'sha256':fixture['sha256'],'driver_base64_matches_source':True,'native_decode':'NOT RUN'}))
