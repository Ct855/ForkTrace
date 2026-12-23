import sys
from playwright.sync_api import sync_playwright
with sync_playwright() as pw:
    browser=pw.chromium.launch(channel='chrome',headless=True)
    page=browser.new_page(viewport={'width':1280,'height':920})
    page.on('pageerror',lambda e:print(e))
    page.goto(sys.argv[1])
    def check(stage):
        page.wait_for_function("() => !document.querySelector('#next').disabled")
        print(page.locator('#step').inner_text(), page.locator('#total').inner_text(),page.locator('#error').inner_text())
        assert page.locator('#num').inner_text().startswith('0'+str(stage))
        assert not page.locator('#error').inner_text()
        assert page.locator('#total').inner_text().startswith('2' if stage==1 else '3')
    check(3)
    page.screenshot(path='preview.png', full_page=True)
    page.locator('#next').click()
    check(4)
    assert '欢迎回来' in page.locator('#code').inner_text()
    page.locator('.tabs button').nth(1).click()
    assert 'isPublic' in page.locator('#code').inner_text()
    page.locator('#next').click()
    check(3)
    page.locator('#replay').click()
    check(1)
    for i in (2,3):
        page.locator('#next').click()
        check(i)
    page.set_viewport_size({'width':390,'height':840})
    assert page.evaluate('document.body.scrollWidth')<=390
    browser.close()
